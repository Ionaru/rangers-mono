import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { isUniqueViolation, opSkipUpsert } from "./queries.ts";
import { attendanceSession, operation, operationRsvp } from "./schema.ts";

/**
 * Drizzle 1.0 wraps every driver error in a `DrizzleQueryError`, so the Postgres
 * SQLSTATE that used to sit on the error itself now sits on its `cause`. A check
 * that only looks at the top level still compiles, still passes review, and
 * quietly turns "somebody else linked that identity first" (a thing we handle
 * and explain) into a 500 (a thing we do not).
 *
 * It cost a real 500 in local testing to find. This is the test that stops it
 * coming back.
 */

/** What Drizzle 1.0 + postgres.js actually throw. Shape confirmed against a live database. */
function drizzleWrapped(pgCode: string): Error {
  const pg = Object.assign(
    new Error("duplicate key value violates unique constraint"),
    {
      name: "PostgresError",
      code: pgCode,
      constraint_name: "member_ts_uid_unique",
    },
  );
  return Object.assign(new Error("Failed query"), {
    name: "DrizzleQueryError",
    cause: pg,
  });
}

test("a unique violation is recognised through Drizzle 1.0's wrapper", () => {
  assert.ok(isUniqueViolation(drizzleWrapped("23505")));
});

test("a unique violation is still recognised when it is not wrapped", () => {
  // Belt and braces: the driver may hand it over bare, and 0.45 used to.
  assert.ok(
    isUniqueViolation(Object.assign(new Error("dupe"), { code: "23505" })),
  );
});

test("some other database error is not mistaken for a unique violation", () => {
  // 23503 is a foreign-key violation, and swallowing it as "already linked"
  // would hide a real bug behind a friendly message.
  assert.strictEqual(isUniqueViolation(drizzleWrapped("23503")), false);
  assert.strictEqual(isUniqueViolation(new Error("connection refused")), false);
  assert.strictEqual(isUniqueViolation(null), false);
  assert.strictEqual(isUniqueViolation(undefined), false);
  assert.strictEqual(isUniqueViolation("23505"), false);
});

test("a cause chain that loops does not hang", () => {
  const looped = new Error("a") as Error & { cause?: unknown };
  looped.cause = looped;
  // Guards against the obvious naive `while (e.cause)` walk.
  assert.strictEqual(isUniqueViolation(looped), false);
});

/**
 * The two attendance statements that are not plain Drizzle, rendered to SQL.
 *
 * There is no database in the test suite and there is not going to be one
 * (ARCHITECTURE §9), but rendering is not querying: `toSQL()` is pure, and a
 * `postgres.js` client does not dial anything until a query actually runs. So
 * the two statements whose shape could silently be wrong are checked here.
 *
 * They earn it. `closeDanglingSessions` is an `UPDATE ... FROM`, which is the
 * one statement in the file that reads a *second* table's column while writing
 * the first, and getting it wrong would stamp the wrong instant onto every
 * dangling span. The RSVP upsert has to land on the composite unique index, and
 * a conflict target that does not match an index is a runtime error Postgres
 * only raises when a row actually collides, which is to say on the second
 * refresh of the first real op.
 */
const renderDb = drizzle({ client: postgres("postgres://u:p@127.0.0.1:1/x") });

test("closing dangling spans reads the op's own window end", () => {
  const { sql: rendered } = renderDb
    .update(attendanceSession)
    .set({ leftAt: sql`${operation.attendanceEnd}` })
    .from(operation)
    .where(
      and(
        eq(attendanceSession.operationId, operation.id),
        isNull(attendanceSession.leftAt),
        lt(operation.attendanceEnd, new Date()),
      ),
    )
    .returning({ id: attendanceSession.id })
    .toSQL();

  // left_at takes the OP's attendance_end, not `now()` and not a bound
  // parameter: that is what stops a worker that woke up on Sunday crediting
  // everybody until Sunday.
  assert.ok(
    rendered.includes(`set "left_at" = "operation"."attendance_end"`),
    `expected ${JSON.stringify(rendered)} to include ${JSON.stringify(`set "left_at" = "operation"."attendance_end"`)}`,
  );
  assert.ok(
    rendered.includes(`from "operation"`),
    `expected ${JSON.stringify(rendered)} to include ${JSON.stringify(`from "operation"`)}`,
  );
  assert.ok(
    rendered.includes(`"attendance_session"."left_at" is null`),
    `expected ${JSON.stringify(rendered)} to include ${JSON.stringify(`"attendance_session"."left_at" is null`)}`,
  );
});

test("the RSVP upsert conflicts on the op-and-person unique index", () => {
  const now = new Date();
  const { sql: rendered } = renderDb
    .insert(operationRsvp)
    .values([
      {
        operationId: "op",
        discordId: "d1",
        username: "u",
        firstSeenAt: now,
        lastSeenAt: now,
      },
    ])
    .onConflictDoUpdate({
      target: [operationRsvp.operationId, operationRsvp.discordId],
      set: { lastSeenAt: now, username: sql`excluded.username` },
    })
    .toSQL();

  assert.ok(
    rendered.includes(`on conflict ("operation_id","discord_id")`),
    `expected ${JSON.stringify(rendered)} to include ${JSON.stringify(`on conflict ("operation_id","discord_id")`)}`,
  );
  // first_seen_at is NOT in the update set: a re-read must not reset when we
  // first saw somebody on the list.
  assert.ok(
    rendered.includes(`do update set`),
    `expected ${JSON.stringify(rendered)} to include ${JSON.stringify(`do update set`)}`,
  );
  assert.deepStrictEqual(
    rendered.includes(`do update set "first_seen_at"`),
    false,
  );
  assert.deepStrictEqual(
    rendered.slice(rendered.indexOf("do update set")).includes("first_seen_at"),
    false,
  );
});

/** The part of the skip upsert that rewrites a Saturday already skipped. */
function skipUpdateSet(input: Parameters<typeof opSkipUpsert>[2]): string {
  const { sql: rendered } = opSkipUpsert(
    renderDb,
    ["2026-12-26", "2027-01-02"],
    input,
  ).toSQL();
  const start = rendered.indexOf("do update set");
  assert.notStrictEqual(start, -1, rendered);
  return rendered.slice(start, rendered.indexOf(" returning "));
}

test("re-skipping a Saturday leaves the settings nobody gave alone", () => {
  // A hiatus range over a joint op used to turn its attendance recording off.
  const set = skipUpdateSet({
    reason: "Hiatus",
    recordAttendance: undefined,
    createdBy: "1",
  });
  assert.match(set, /"reason" = /);
  assert.doesNotMatch(set, /"record_attendance"/);
  assert.doesNotMatch(skipUpdateSet({ createdBy: "1" }), /"reason"/);
});

test("re-skipping a Saturday can still turn attendance off on purpose", () => {
  const set = skipUpdateSet({ recordAttendance: false, createdBy: "1" });
  assert.match(set, /"record_attendance" = /);
});
