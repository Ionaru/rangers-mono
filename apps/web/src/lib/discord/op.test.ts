import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_SKIP_REASON } from "@7r/discord";
import { skipListText } from "./op.ts";

test("the skip list names the reason and whether attendance is kept", () => {
  assert.strictEqual(
    skipListText([
      { date: "2027-01-02", reason: "Hiatus", recordAttendance: false },
      { date: "2027-01-09", reason: null, recordAttendance: true },
    ]),
    "Skipped Saturdays:\n- **2027-01-02**: Hiatus\n- **2027-01-09** (attendance still recorded)",
  );
  assert.match(skipListText([]), /No upcoming/);
});

test("the longest possible list still fits in one Discord message", () => {
  const skips = Array.from({ length: 60 }, () => ({
    date: "2027-01-02",
    reason: "x".repeat(MAX_SKIP_REASON),
    recordAttendance: true,
  }));
  const text = skipListText(skips);
  assert.ok(text.length <= 2000, `${text.length} characters`);
  assert.match(text, /and 48 more/);
});
