import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  sql,
} from "drizzle-orm";
import type { Db } from "./client.ts";
import {
  assignable,
  attendanceSession,
  linkCode,
  member,
  operation,
  operationRsvp,
  opSkip,
} from "./schema.ts";
import { authAccount } from "./auth-schema.ts";
import type {
  Assignable,
  LinkCode,
  Member,
  Operation,
  OpSkip,
} from "./schema.ts";
import type { AssignableKind } from "@7r/domain";

/** Queries live beside the schema (ADR 0008), so callers never import drizzle themselves. */

/** Round-trips to Postgres. Throws if the database is unreachable. */
export async function ping(db: Db): Promise<void> {
  await db.execute(sql`select 1`);
}

/** Postgres's SQLSTATE for a unique violation. */
const UNIQUE_VIOLATION = "23505";

/**
 * Postgres raised a unique violation.
 *
 * There is exactly one place this is not a bug: two people racing to link the
 * same identity. `/internal/ts/clients` already hides the TeamSpeak identities
 * that are taken, but it is a list rendered a moment ago, so the check and the
 * write are not atomic and the database is the only thing that can be. Callers
 * turn this into "that identity is already linked", not a 500.
 *
 * **It walks the cause chain, and that is not defensive programming, it is
 * required.** Drizzle 1.0 wraps every driver error in a `DrizzleQueryError`, so
 * the SQLSTATE that used to sit on the error now sits on its `cause`. Checking
 * only the top level compiles, passes review, and silently turns a handled
 * "someone else linked that first" into a 500 (ADR 0016).
 */
export function isUniqueViolation(error: unknown): boolean {
  // Bounded, because `cause` is an ordinary property and nothing stops it
  // pointing at itself. An unbounded walk would hang the request instead of
  // answering it, which is a worse bug than the one this function prevents.
  let cause: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (typeof cause !== "object" || cause === null) return false;
    if ((cause as { code?: unknown }).code === UNIQUE_VIOLATION) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

// ---------------------------------------------------------------- member

export async function findMemberByDiscordId(
  db: Db,
  discordId: string,
): Promise<Member | undefined> {
  const [row] = await db
    .select()
    .from(member)
    .where(eq(member.discordId, discordId));
  return row;
}

/**
 * The member behind a Better Auth session, in one query.
 *
 * `auth_account.account_id` is the Discord snowflake for `provider_id =
 * 'discord'`, and `member.discord_id` is the same snowflake. That is the entire
 * join between the login and the domain (auth-schema.ts): no foreign key, no
 * column bolted onto Better Auth's user table, and nothing to keep in step.
 *
 * A LEFT join, because "signed in but no member row yet" is a real state and the
 * caller has to tell it apart from "not signed in". It happens on a first login,
 * and it is what the guild check gates.
 */
export async function findMemberForAuthUser(
  db: Db,
  authUserId: string,
): Promise<{ discordId: string; member: Member | null } | undefined> {
  const [row] = await db
    .select({ discordId: authAccount.accountId, member })
    .from(authAccount)
    .leftJoin(member, eq(member.discordId, authAccount.accountId))
    .where(
      and(
        eq(authAccount.userId, authUserId),
        eq(authAccount.providerId, "discord"),
      ),
    );
  return row;
}

/**
 * Create the member, or refresh the display name of the one that is already
 * there.
 *
 * Upsert rather than insert, because the row may well exist before its owner
 * ever logs in: the legacy import creates all 150 of them (MIGRATION.md). Their
 * first login is then an *update*, and it is the moment we can finally replace a
 * display name copied out of a 2020 database with the one Discord has today.
 */
export async function upsertMemberOnLogin(
  db: Db,
  input: { discordId: string; displayName: string },
): Promise<Member> {
  const [row] = await db
    .insert(member)
    .values(input)
    .onConflictDoUpdate({
      target: member.discordId,
      set: { displayName: input.displayName, updatedAt: new Date() },
    })
    .returning();
  return row;
}

// ---------------------------------------------------------------- teamspeak link

/**
 * Every TeamSpeak identity already spoken for, and by whom.
 *
 * The worker subtracts these from the online-client list so nobody is offered
 * somebody else's identity to link, but it keeps the member id so it can offer a
 * member their *own* current identity back (a re-link: `pickableClients` in
 * `@7r/identity`). Returning bare uids was the re-link bug: with no way to tell
 * "yours" from "someone else's", the only safe rule was to hide them all.
 *
 * A whole-table scan of a column with ~100 non-null values, which is cheaper
 * than any cleverness would be.
 */
export async function listTeamspeakLinks(
  db: Db,
): Promise<{ memberId: string; tsUid: string }[]> {
  const rows = await db
    .select({ memberId: member.id, tsUid: member.tsUid })
    .from(member)
    .where(sql`${member.tsUid} is not null`);
  return rows.map((r) => ({ memberId: r.memberId, tsUid: r.tsUid! }));
}

/**
 * Issue a challenge, and kill any that is outstanding for this member.
 *
 * One live code at a time, on purpose. Leaving old ones valid would mean a
 * member who clicks "link" three times has three codes in flight, of which two
 * were poked at whoever they mis-picked the first two times, and any of the
 * three would complete the link. The newest intent is the only one that counts.
 */
export async function createLinkCode(
  db: Db,
  input: {
    memberId: string;
    targetTsUid: string;
    code: string;
    expiresAt: Date;
  },
): Promise<LinkCode> {
  return await db.transaction(async (tx) => {
    await tx
      .update(linkCode)
      .set({ consumedAt: new Date() })
      .where(
        and(eq(linkCode.memberId, input.memberId), isNull(linkCode.consumedAt)),
      );

    const [row] = await tx.insert(linkCode).values(input).returning();
    return row;
  });
}

/** The member's one live challenge: unconsumed, unexpired. Undefined if there is none. */
export async function findLiveLinkCode(
  db: Db,
  memberId: string,
): Promise<LinkCode | undefined> {
  const [row] = await db
    .select()
    .from(linkCode)
    .where(
      and(
        eq(linkCode.memberId, memberId),
        isNull(linkCode.consumedAt),
        gt(linkCode.expiresAt, new Date()),
      ),
    );
  return row;
}

/** A wrong guess. Returns the new count so the caller can enforce the cap. */
export async function recordLinkCodeAttempt(
  db: Db,
  linkCodeId: string,
): Promise<number> {
  const [row] = await db
    .update(linkCode)
    .set({ attempts: sql`${linkCode.attempts} + 1` })
    .where(eq(linkCode.id, linkCodeId))
    .returning({ attempts: linkCode.attempts });
  return row?.attempts ?? 0;
}

/** Burn a challenge without linking anything. Used when the attempt cap is hit. */
export async function consumeLinkCode(
  db: Db,
  linkCodeId: string,
): Promise<void> {
  await db
    .update(linkCode)
    .set({ consumedAt: new Date() })
    .where(eq(linkCode.id, linkCodeId));
}

/**
 * The link itself: burn the code, write the identity, and adopt the member's
 * past guest attendance. One transaction, and it has to be.
 *
 * The backfill is the part that is easy to leave out and expensive to add later:
 * a TeamSpeak identity that sat in the Operations channel before its owner ever
 * linked was recorded as a Guest (`member_id is null`), and this is the moment
 * it becomes theirs (IMPLEMENTATION §4 and §7, ADR 0007, ADR 0009). It writes
 * nothing today because attendance does not exist until Phase 6. It is here
 * anyway, because the alternative is remembering to come back for it.
 *
 * `member_id is null` in the WHERE is what makes it safe to run twice, and what
 * stops it stealing a session that some other member already owns.
 *
 * Throws a unique violation if that `ts_uid` belongs to someone else already.
 */
export async function completeTeamspeakLink(
  db: Db,
  input: {
    memberId: string;
    linkCodeId: string;
    tsUid: string;
    tsNickname: string | null;
  },
): Promise<{ backfilledSessions: number }> {
  return await db.transaction(async (tx) => {
    await tx
      .update(linkCode)
      .set({ consumedAt: new Date() })
      .where(eq(linkCode.id, input.linkCodeId));

    await tx
      .update(member)
      .set({
        tsUid: input.tsUid,
        tsNickname: input.tsNickname,
        tsVerifiedAt: new Date(),
        tsLinkMethod: "poke",
        updatedAt: new Date(),
      })
      .where(eq(member.id, input.memberId));

    const backfilled = await tx
      .update(attendanceSession)
      .set({ memberId: input.memberId })
      .where(
        and(
          eq(attendanceSession.tsUid, input.tsUid),
          isNull(attendanceSession.memberId),
        ),
      )
      .returning({ id: attendanceSession.id });

    return { backfilledSessions: backfilled.length };
  });
}

/**
 * Unlink.
 *
 * Deliberately does NOT un-attribute attendance already credited to this member.
 * The docs leave this undefined, so: the backfill only ever fills nulls, and
 * unlinking only ever clears the identity. Attendance is a statistic about
 * evenings a person actually attended (ADR 0010), and they still attended them.
 * Making unlink retroactive would also make it a way to rewrite history.
 */
export async function clearTeamspeakLink(
  db: Db,
  memberId: string,
): Promise<void> {
  await db
    .update(member)
    .set({
      tsUid: null,
      tsNickname: null,
      tsVerifiedAt: null,
      tsLinkMethod: null,
      updatedAt: new Date(),
    })
    .where(eq(member.id, memberId));
}

// ---------------------------------------------------------------- steam link

/**
 * Steam OpenID proved this SteamID64 belongs to them.
 *
 * This is also the upgrade path for the 23 links the legacy import seeded as
 * `manual`: re-linking through OpenID overwrites the method and finally stamps a
 * real `steam_verified_at`.
 *
 * Throws a unique violation if that Steam account is already on another member.
 */
export async function setSteamLink(
  db: Db,
  input: { memberId: string; steamId: string },
): Promise<void> {
  await db
    .update(member)
    .set({
      steamId: input.steamId,
      steamVerifiedAt: new Date(),
      steamLinkMethod: "openid",
      updatedAt: new Date(),
    })
    .where(eq(member.id, input.memberId));
}

export async function clearSteamLink(db: Db, memberId: string): Promise<void> {
  await db
    .update(member)
    .set({
      steamId: null,
      steamVerifiedAt: null,
      steamLinkMethod: null,
      updatedAt: new Date(),
    })
    .where(eq(member.id, memberId));
}

// ---------------------------------------------------------------- legacy import

/**
 * One row of the legacy import (MIGRATION.md).
 *
 * Idempotent by `discordId`, so the whole import can be re-run: it is a one-shot
 * script, and a one-shot script that cannot be run twice is a one-shot script
 * you are afraid of.
 *
 * It only ever *fills* identity columns, never clears them, and never touches a
 * link that has since been verified for real. A member who has already linked
 * TeamSpeak through the poke flow must not be demoted back to `legacy_import` by
 * someone re-running the importer, which is what a naive upsert would do.
 */
export async function upsertLegacyMember(
  db: Db,
  input: {
    discordId: string;
    displayName: string;
    tsUid: string | null;
    tsNickname: string | null;
    steamId: string | null;
  },
): Promise<{ inserted: boolean }> {
  const values = {
    discordId: input.discordId,
    displayName: input.displayName,
    ...(input.tsUid
      ? {
          tsUid: input.tsUid,
          tsNickname: input.tsNickname,
          tsLinkMethod: "legacy_import" as const,
        }
      : {}),
    ...(input.steamId
      ? { steamId: input.steamId, steamLinkMethod: "manual" as const }
      : {}),
  };

  const [row] = await db
    .insert(member)
    .values(values)
    .onConflictDoUpdate({
      target: member.discordId,
      set: {
        displayName: input.displayName,
        updatedAt: new Date(),
        // `coalesce(existing, new)`: fill a gap, never overwrite. A member who
        // has verified their identity for real keeps it.
        tsUid: sql`coalesce(${member.tsUid}, ${input.tsUid})`,
        tsNickname: sql`coalesce(${member.tsNickname}, ${input.tsNickname})`,
        tsLinkMethod: sql`coalesce(${member.tsLinkMethod}, ${
          input.tsUid ? "legacy_import" : null
        })`,
        steamId: sql`coalesce(${member.steamId}, ${input.steamId})`,
        steamLinkMethod: sql`coalesce(${member.steamLinkMethod}, ${
          input.steamId ? "manual" : null
        })`,
      },
    })
    .returning({ createdAt: member.createdAt, updatedAt: member.updatedAt });

  // An insert stamps both from the same `now()`; an update moves updatedAt on.
  return {
    inserted: row.createdAt.getTime() === row.updatedAt.getTime(),
  };
}

/**
 * Every member who has a linked TeamSpeak identity, keyed by that identity.
 *
 * This is the bridge that lets TeamSpeak answer a question about Discord. It is
 * needed exactly once, for the badge backfill: badges never existed as Discord
 * roles, so the live TeamSpeak groups are the only current record of who has
 * earned what, and this is what turns a TeamSpeak uid back into a person we can
 * give a Discord role to.
 *
 * After that backfill, the arrow reverses for good: Discord becomes authoritative
 * for badges like every other Assignable (ADR 0002), and the sync only ever
 * writes TeamSpeak.
 */
export async function membersByTsUid(
  db: Db,
): Promise<
  Map<string, { id: string; discordId: string; displayName: string }>
> {
  const rows = await db
    .select({
      id: member.id,
      discordId: member.discordId,
      displayName: member.displayName,
      tsUid: member.tsUid,
    })
    .from(member)
    .where(sql`${member.tsUid} is not null`);

  return new Map(
    rows.map((row) => [
      row.tsUid!,
      {
        id: row.id,
        discordId: row.discordId,
        displayName: row.displayName,
      },
    ]),
  );
}

// ---------------------------------------------------------------- assignable

/** The whole mapping, in display order. The reconcile reads this once per pass. */
export async function listAssignables(db: Db): Promise<Assignable[]> {
  return await db
    .select()
    .from(assignable)
    .orderBy(asc(assignable.kind), asc(assignable.sortOrder));
}

/**
 * One row of the Assignable seed (ADR 0009): the git-tracked config is the
 * source of record, and this is how it is applied.
 *
 * Idempotent by `discordRoleId`, and unlike `upsertLegacyMember` it OVERWRITES:
 * a re-run after a corrected sgid mapping must correct the row, not politely
 * keep the wrong number. The table is derived state; the config file is the
 * truth (MIGRATION.md wants exactly this: re-runnable after a sgid fix).
 */
export async function upsertAssignable(
  db: Db,
  input: {
    kind: AssignableKind;
    name: string;
    discordRoleId: string;
    tsSgid: number | null;
    sortOrder: number;
  },
): Promise<void> {
  await db
    .insert(assignable)
    .values(input)
    .onConflictDoUpdate({
      target: assignable.discordRoleId,
      set: {
        kind: input.kind,
        name: input.name,
        tsSgid: input.tsSgid,
        sortOrder: input.sortOrder,
      },
    });
}

// ---------------------------------------------------------------- operations

/**
 * The op row for a Saturday, creating it if this is the first time we have seen
 * that date. The unique `date` column makes the insert the create-once lock: two
 * ticks racing to open the same week both call this, one inserts and one no-ops,
 * and both read back the same row.
 *
 * It writes only the op's windows, never the Discord event id or the prep and
 * announce stamps: those are filled by `setOperationDiscordEvent`,
 * `markOperationPrepared` and `markOperationAnnounced` as their steps succeed, so
 * a re-run after a partial failure resumes rather than overwriting progress with
 * nulls.
 */
export async function getOrCreateWeeklyOperation(
  db: Db,
  input: {
    date: string;
    attendanceStart: Date;
    attendanceEnd: Date;
    eventEnd: Date;
  },
): Promise<Operation> {
  await db
    .insert(operation)
    .values(input)
    .onConflictDoNothing({ target: operation.date });

  const [row] = await db
    .select()
    .from(operation)
    .where(eq(operation.date, input.date));
  return row;
}

/**
 * The op for one date, or undefined if the weekly job has not opened it yet.
 *
 * The read-only counterpart of `getOrCreateWeeklyOperation`, and the reason it
 * exists is `attendance:preview`: that task must be able to ask about the
 * *coming* Saturday without creating its row as a side effect of looking.
 */
export async function findOperationByDate(
  db: Db,
  date: string,
): Promise<Operation | undefined> {
  const [row] = await db
    .select()
    .from(operation)
    .where(eq(operation.date, date));
  return row;
}

/**
 * Record the created event's id on the op row.
 *
 * `where discord_event_id is null` makes it a no-op once set, so a duplicate call
 * (a retried tick) cannot overwrite the id, and a second event is never created
 * behind the first: the null check here is the same guard the weekly job reads
 * before deciding whether to create an event at all.
 */
export async function setOperationDiscordEvent(
  db: Db,
  operationId: string,
  discordEventId: string,
): Promise<void> {
  await db
    .update(operation)
    .set({ discordEventId })
    .where(
      and(eq(operation.id, operationId), isNull(operation.discordEventId)),
    );
}

/** Stamp that the mission-maker prep ping went out. No-op if already stamped. */
export async function markOperationPrepared(
  db: Db,
  operationId: string,
): Promise<void> {
  await db
    .update(operation)
    .set({ preparedAt: new Date() })
    .where(and(eq(operation.id, operationId), isNull(operation.preparedAt)));
}

/** Stamp that the @everyone announcement went out. No-op if already stamped. */
export async function markOperationAnnounced(
  db: Db,
  operationId: string,
): Promise<void> {
  await db
    .update(operation)
    .set({ announcedAt: new Date() })
    .where(and(eq(operation.id, operationId), isNull(operation.announcedAt)));
}

// ---------------------------------------------------------------- skipped ops

/** The skip for one Saturday, or undefined if the op is on. */
export async function findOpSkip(
  db: Db,
  date: string,
): Promise<OpSkip | undefined> {
  const [row] = await db.select().from(opSkip).where(eq(opSkip.date, date));
  return row;
}

/** Every skip on or after `from`, soonest first. */
export async function listOpSkips(db: Db, from: string): Promise<OpSkip[]> {
  return await db
    .select()
    .from(opSkip)
    .where(gte(opSkip.date, from))
    .orderBy(asc(opSkip.date));
}

/**
 * What `/op skip` was given. An omitted setting is not the same as its default:
 * see `opSkipUpsert`.
 */
export interface OpSkipInput {
  reason?: string;
  recordAttendance?: boolean;
  createdBy: string | null;
}

/**
 * The statement behind `setOpSkips`, apart so a test can render it.
 *
 * An omitted setting takes the column default on a new skip and leaves an
 * existing one alone (Drizzle drops `undefined` from `set`). A hiatus range laid
 * over a joint op must not quietly turn that op's attendance recording off:
 * nothing errors, and an evening nobody sampled cannot be recovered.
 */
export function opSkipUpsert(db: Db, dates: string[], input: OpSkipInput) {
  return db
    .insert(opSkip)
    .values(dates.map((date) => ({ date, ...input })))
    .onConflictDoUpdate({ target: opSkip.date, set: input })
    .returning();
}

/** Skip these Saturdays. Returns the skips as they now stand, soonest first. */
export async function setOpSkips(
  db: Db,
  dates: string[],
  input: OpSkipInput,
): Promise<OpSkip[]> {
  const skips = await opSkipUpsert(db, dates, input);
  return skips.sort((a, b) => a.date.localeCompare(b.date));
}

/** Un-skip these Saturdays. Returns the ones that really were skipped, in order. */
export async function clearOpSkips(db: Db, dates: string[]): Promise<string[]> {
  const cleared = await db
    .delete(opSkip)
    .where(inArray(opSkip.date, dates))
    .returning({ date: opSkip.date });
  return cleared.map((row) => row.date).sort();
}

/** Which of these Saturdays the weekly job has already created an event for. */
export async function listDatesWithEvent(
  db: Db,
  dates: string[],
): Promise<string[]> {
  const rows = await db
    .select({ date: operation.date })
    .from(operation)
    .where(
      and(inArray(operation.date, dates), isNotNull(operation.discordEventId)),
    )
    .orderBy(asc(operation.date));
  return rows.map((row) => row.date);
}

// ---------------------------------------------------------------- role sync

/** A member as the reconcile iterates them: linked, with their disabled state. */
export interface SyncMember {
  id: string;
  discordId: string;
  displayName: string;
  tsUid: string;
  disabledAt: Date | null;
}

/**
 * Every member with a linked TeamSpeak identity: the set the reconcile
 * iterates. OUR members, never the guild list, which is the leaver fix the
 * design hangs on (§4.4): a leaver vanishes from the guild poll but not from
 * here, so their desired set is empty and every owned group comes off.
 */
export async function listSyncMembers(db: Db): Promise<SyncMember[]> {
  const rows = await db
    .select({
      id: member.id,
      discordId: member.discordId,
      displayName: member.displayName,
      tsUid: member.tsUid,
      disabledAt: member.disabledAt,
    })
    .from(member)
    .where(sql`${member.tsUid} is not null`);

  return rows.map((r) => ({ ...r, tsUid: r.tsUid! }));
}

/** Stamp `disabled_at`: first seen missing from the guild (§4.4). */
export async function setMemberDisabledAt(
  db: Db,
  memberId: string,
): Promise<void> {
  await db
    .update(member)
    .set({ disabledAt: new Date(), updatedAt: new Date() })
    .where(eq(member.id, memberId));
}

/** Clear `disabled_at`: seen back in the guild (reconcile.ts says why). */
export async function clearMemberDisabledAt(
  db: Db,
  memberId: string,
): Promise<void> {
  await db
    .update(member)
    .set({ disabledAt: null, updatedAt: new Date() })
    .where(eq(member.id, memberId));
}

/** A linked member, reduced to what nickname triage needs. */
export interface LinkedMemberLite {
  displayName: string;
  tsNickname: string | null;
  tsUid: string;
}

/**
 * Every linked member, for matching an unlinked TeamSpeak nickname against people
 * we already know.
 *
 * The badge backfill uses this to triage its unmapped holders: an unmapped
 * TeamSpeak identity whose nickname matches a member who is linked under a
 * *different* uid is almost certainly that member on a reinstalled client, which
 * is a very different problem (grant the Discord role, they keep it) from a
 * stranger who left the unit (ignore). Names are a hint, not proof: a human
 * confirms before granting.
 */
export async function listLinkedMembers(db: Db): Promise<LinkedMemberLite[]> {
  const rows = await db
    .select({
      displayName: member.displayName,
      tsNickname: member.tsNickname,
      tsUid: member.tsUid,
    })
    .from(member)
    .where(sql`${member.tsUid} is not null`);

  return rows.map((r) => ({
    displayName: r.displayName,
    tsNickname: r.tsNickname,
    tsUid: r.tsUid!,
  }));
}

// ---------------------------------------------------------------- attendance

/** A span the sampler opened and has not yet closed, as it comes back from the database. */
export interface OpenAttendanceSession {
  id: string;
  tsUid: string;
  tsNickname: string | null;
  joinedAt: Date;
}

/**
 * The spans still open for one op: the sampler's carried state.
 *
 * State lives here rather than in a module variable on purpose. The worker is
 * restarted by every deploy, and an op runs for three hours: in-memory state
 * would mean a redeploy at 21:00 either loses everyone's join time or, worse,
 * re-opens spans that are already open and double-counts them. Reading it back
 * each tick costs one indexed select of a handful of rows.
 */
export async function listOpenAttendanceSessions(
  db: Db,
  operationId: string,
): Promise<OpenAttendanceSession[]> {
  return await db
    .select({
      id: attendanceSession.id,
      tsUid: attendanceSession.tsUid,
      tsNickname: attendanceSession.tsNickname,
      joinedAt: attendanceSession.joinedAt,
    })
    .from(attendanceSession)
    .where(
      and(
        eq(attendanceSession.operationId, operationId),
        isNull(attendanceSession.leftAt),
      ),
    );
}

/**
 * Open spans for everyone who has just arrived in the channel.
 *
 * `memberId` is resolved by the caller from the identity links and is null for a
 * Guest. It is stamped at insert rather than joined on read so the row records
 * who we believed it was at the time; a guest row is later adopted by
 * `completeTeamspeakLink`'s backfill, which is the only thing that changes it.
 */
export async function openAttendanceSessions(
  db: Db,
  operationId: string,
  rows: readonly {
    memberId: string | null;
    tsUid: string;
    tsNickname: string | null;
    joinedAt: Date;
  }[],
): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(attendanceSession)
    .values(rows.map((row) => ({ ...row, operationId })));
}

/** Close spans whose identities are no longer in the channel. */
export async function closeAttendanceSessions(
  db: Db,
  ids: readonly string[],
  leftAt: Date,
): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(attendanceSession)
    .set({ leftAt })
    .where(inArray(attendanceSession.id, ids));
}

/**
 * Carry a mid-op rename onto the open span.
 *
 * Cosmetic, and only worth doing because the nickname on the row is what the
 * views show for a Guest: an identity that nobody can name any other way is a
 * lot easier to place under the name it was actually using.
 */
export async function renameAttendanceSessions(
  db: Db,
  renames: readonly { id: string; tsNickname: string }[],
): Promise<void> {
  // Concurrent rather than sequential: the rows are distinct by construction
  // (one span per identity), so nothing here waits on anything else here, and a
  // break where several people re-tag at once should not be N round trips deep.
  await Promise.all(
    renames.map((rename) =>
      db
        .update(attendanceSession)
        .set({ tsNickname: rename.tsNickname })
        .where(eq(attendanceSession.id, rename.id)),
    ),
  );
}

/**
 * Close every span left open on an op whose window has already ended.
 *
 * The self-healing sweep, run on every tick that falls outside an op window. It
 * is what closes the spans of a worker that was killed mid-op, and what closes
 * everyone still in the channel at 23:00, without either needing its own code
 * path: `left_at` lands on the op's own `attendance_end`, so nobody is credited
 * for the debrief and a dangling span can never be read as "present until the
 * window end" forever.
 *
 * Returns how many it closed, which is worth logging: a non-zero count outside
 * the ordinary end-of-op sweep means the worker missed the end of an op.
 */
export async function closeDanglingSessions(db: Db): Promise<number> {
  const closed = await db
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
    .returning({ id: attendanceSession.id });
  return closed.length;
}

/**
 * Stamp that the Operations channel was read for this op.
 *
 * Unconditional, unlike the weekly job's one-shot stamps: this is the sampler's
 * liveness mark and the instant a restart closes open spans at, so every
 * successful sample moves it.
 */
export async function recordAttendanceSample(
  db: Db,
  operationId: string,
  at: Date,
): Promise<void> {
  await db
    .update(operation)
    .set({ lastSampleAt: at })
    .where(eq(operation.id, operationId));
}

/**
 * Attribute a Guest's sessions to a member by hand (`/attendance claim`).
 *
 * The rare fallback: linking backfills guests automatically
 * (`completeTeamspeakLink`), so this is only for an identity whose owner will
 * never link it. `member_id is null` in the WHERE is the same guard the backfill
 * uses, and it is what makes this safe to run twice and unable to take a session
 * some other member already owns.
 */
export async function claimGuestSessions(
  db: Db,
  tsUid: string,
  memberId: string,
): Promise<number> {
  const claimed = await db
    .update(attendanceSession)
    .set({ memberId })
    .where(
      and(
        eq(attendanceSession.tsUid, tsUid),
        isNull(attendanceSession.memberId),
      ),
    )
    .returning({ id: attendanceSession.id });
  return claimed.length;
}

// ---------------------------------------------------------------- event RSVP

/**
 * Record the op event's Interested list as it stood at this refresh (ADR 0020).
 *
 * An upsert on (operation_id, discord_id): `first_seen_at` survives, `last_seen_at`
 * moves. Run every ATTENDANCE_RSVP_REFRESH_SECONDS through the op, so somebody
 * who signs up at 20:40 is still recorded and a worker that booted late still
 * gets a list. Somebody who *withdraws* keeps their row with a stale
 * `last_seen_at`, which is the honest record of what happened.
 *
 * `rsvp_refreshed_at` is stamped in the same transaction as the rows, so the
 * pacing marker can never claim a refresh that did not land.
 */
export async function upsertOperationRsvps(
  db: Db,
  operationId: string,
  users: readonly { discordId: string; username: string | null }[],
  at: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (users.length > 0) {
      await tx
        .insert(operationRsvp)
        .values(
          users.map((user) => ({
            operationId,
            discordId: user.discordId,
            username: user.username,
            firstSeenAt: at,
            lastSeenAt: at,
          })),
        )
        .onConflictDoUpdate({
          target: [operationRsvp.operationId, operationRsvp.discordId],
          set: { lastSeenAt: at, username: sql`excluded.username` },
        });
    }

    await tx
      .update(operation)
      .set({ rsvpRefreshedAt: at })
      .where(eq(operation.id, operationId));
  });
}

// ------------------------------------------------------- attendance, read side

/**
 * The ops that have already happened, newest first.
 *
 * Filtered on `attendance_start`, not on `date`: the weekly job creates the row
 * days ahead of the op, and an op that has not started has nothing to show.
 *
 * A skipped Saturday whose attendance was not recorded is left out. It usually
 * has no row at all, but one skipped after the event was created does, and it
 * would read as an op nobody came to.
 */
export async function listRecentOperations(
  db: Db,
  limit: number,
): Promise<Operation[]> {
  return await db
    .select()
    .from(operation)
    .where(
      and(
        lt(operation.attendanceStart, new Date()),
        notExists(
          db
            .select({ date: opSkip.date })
            .from(opSkip)
            .where(
              and(
                eq(opSkip.date, operation.date),
                eq(opSkip.recordAttendance, false),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(operation.attendanceStart))
    .limit(limit);
}

/** One recorded span, with the member's name where there is a member. */
export interface AttendanceRow {
  operationId: string;
  memberId: string | null;
  displayName: string | null;
  tsUid: string;
  tsNickname: string | null;
  joinedAt: Date;
  leftAt: Date | null;
}

/**
 * Every recorded span for a set of ops, for the domain rollups to fold.
 *
 * Rows rather than aggregates, deliberately: the credit rule clamps each span to
 * the op's window and that lives in `@7r/domain` (`summariseOperation`), in one
 * place, tested. A run of ops is a few hundred rows, so there is nothing to be
 * bought by expressing the clamp in SQL and a rule in two dialects to be lost.
 */
export async function listAttendanceForOperations(
  db: Db,
  operationIds: readonly string[],
): Promise<AttendanceRow[]> {
  if (operationIds.length === 0) return [];
  return await db
    .select({
      operationId: attendanceSession.operationId,
      memberId: attendanceSession.memberId,
      displayName: member.displayName,
      tsUid: attendanceSession.tsUid,
      tsNickname: attendanceSession.tsNickname,
      joinedAt: attendanceSession.joinedAt,
      leftAt: attendanceSession.leftAt,
    })
    .from(attendanceSession)
    .leftJoin(member, eq(attendanceSession.memberId, member.id))
    .where(inArray(attendanceSession.operationId, operationIds))
    .orderBy(asc(attendanceSession.joinedAt));
}

/**
 * One member's own spans across a set of ops, for their profile card.
 *
 * Narrow on purpose. The unit-wide view needs every attendee of every op; a
 * member looking at their own profile needs one row set, and making them pay for
 * the whole roster's would be the most-loaded page in the app doing the most
 * work in it.
 */
export async function listAttendanceForMember(
  db: Db,
  memberId: string,
  operationIds: readonly string[],
): Promise<AttendanceRow[]> {
  if (operationIds.length === 0) return [];
  return await db
    .select({
      operationId: attendanceSession.operationId,
      memberId: attendanceSession.memberId,
      displayName: member.displayName,
      tsUid: attendanceSession.tsUid,
      tsNickname: attendanceSession.tsNickname,
      joinedAt: attendanceSession.joinedAt,
      leftAt: attendanceSession.leftAt,
    })
    .from(attendanceSession)
    .leftJoin(member, eq(attendanceSession.memberId, member.id))
    .where(
      and(
        eq(attendanceSession.memberId, memberId),
        inArray(attendanceSession.operationId, operationIds),
      ),
    )
    .orderBy(asc(attendanceSession.joinedAt));
}

/**
 * The ops one Discord account said it was coming to, out of a set.
 *
 * Keyed on `discord_id` rather than on a member id because that is what
 * `operation_rsvp` stores (ADR 0020): the member join happens on read, and for a
 * single member it is simply not needed.
 */
export async function listRsvpOperationsForDiscordId(
  db: Db,
  discordId: string,
  operationIds: readonly string[],
): Promise<string[]> {
  if (operationIds.length === 0) return [];
  const rows = await db
    .select({ operationId: operationRsvp.operationId })
    .from(operationRsvp)
    .where(
      and(
        eq(operationRsvp.discordId, discordId),
        inArray(operationRsvp.operationId, operationIds),
      ),
    );
  return rows.map((row) => row.operationId);
}

/** One captured RSVP, resolved to a member where the responder is one. */
export interface RsvpRow {
  operationId: string;
  discordId: string;
  memberId: string | null;
  displayName: string | null;
  username: string | null;
}

/**
 * The captured Interested lists for a set of ops.
 *
 * The join to `member` is on `discord_id` and happens **here, at read time**,
 * which is why `operation_rsvp` stores no member id: somebody who first logs in
 * a month after an op is matched against it correctly, with nothing to backfill.
 */
export async function listRsvpsForOperations(
  db: Db,
  operationIds: readonly string[],
): Promise<RsvpRow[]> {
  if (operationIds.length === 0) return [];
  return await db
    .select({
      operationId: operationRsvp.operationId,
      discordId: operationRsvp.discordId,
      memberId: member.id,
      displayName: member.displayName,
      username: operationRsvp.username,
    })
    .from(operationRsvp)
    .leftJoin(member, eq(operationRsvp.discordId, member.discordId))
    .where(inArray(operationRsvp.operationId, operationIds));
}

/** Every member the roster view lists, disabled ones included but marked. */
export interface RosterMember {
  id: string;
  displayName: string;
  tsUid: string | null;
  disabledAt: Date | null;
}

/** The roster the attendance page joins its per-member totals onto. */
export async function listRosterMembers(db: Db): Promise<RosterMember[]> {
  return await db
    .select({
      id: member.id,
      displayName: member.displayName,
      tsUid: member.tsUid,
      disabledAt: member.disabledAt,
    })
    .from(member)
    .orderBy(asc(member.displayName));
}
