import { getOpStartConfig } from "@7r/config";
import {
  clearOpSkips,
  getDb,
  listDatesWithEvent,
  listOpSkips,
  type OpSkip,
  setOpSkips,
} from "@7r/db";
import {
  type CommandOptionPayload,
  type Interaction,
  interactionUserId,
  optionValue,
  subcommandOf,
} from "@7r/discord";
import {
  isoDateInZone,
  MAX_SKIP_SATURDAYS,
  type SaturdayRange,
  upcomingSaturdays,
} from "@7r/domain";
import { adminCommand } from "./admin-command.ts";

/**
 * `/op skip`, `/op unskip` and `/op skips`: call the weekly op off for a hiatus,
 * or for a weekend spent on somebody else's op (ADR 0009, IMPLEMENTATION §7).
 *
 * This only writes `op_skip`. The worker reads it on every tick, so a skip takes
 * effect without a deploy or a restart.
 */
export function opCommand(interaction: Interaction): Response {
  return adminCommand(interaction, async (reply) => {
    const sub = subcommandOf(interaction.data);
    switch (sub?.name) {
      case "skip":
        await reply(await skip(sub.options, interactionUserId(interaction)));
        return;
      case "unskip":
        await reply(await unskip(sub.options));
        return;
      case "skips":
        await reply(skipListText(await listOpSkips(getDb(), today())));
        return;
      default:
        await reply("Unknown subcommand.");
    }
  });
}

type Options = readonly CommandOptionPayload[] | undefined;

async function skip(options: Options, by: string | null): Promise<string> {
  const range = saturdaysFrom(options);
  if (!range.ok) return rangeErrorText(range.reason);

  // Left undefined when omitted, so a Saturday already skipped keeps its setting.
  const recordAttendance = optionValue(options, "record_attendance");
  const db = getDb();
  const skips = await setOpSkips(db, range.dates, {
    reason: optionValue(options, "reason"),
    recordAttendance:
      recordAttendance === undefined ? undefined : recordAttendance === "true",
    createdBy: by,
  });

  const lines = [skippedText(skips)];
  const withEvent = await listDatesWithEvent(db, range.dates);
  if (withEvent.length > 0) {
    lines.push(
      `The bot already created an event for ${dateList(withEvent)}. Skipping ` +
        `does not remove it, so delete it in Discord if it is still there.`,
    );
  }
  return lines.join("\n");
}

/** What `/op skip` did, from the stored skips rather than from what was typed. */
export function skippedText(
  skips: readonly Pick<OpSkip, "date" | "recordAttendance">[],
): string {
  const recorded = skips.filter((s) => s.recordAttendance).map((s) => s.date);
  const attendance =
    recorded.length === 0
      ? ", and attendance is not recorded."
      : recorded.length === skips.length
        ? "; attendance is still recorded."
        : `. Attendance is still recorded for ${dateList(recorded)}, not for the rest.`;
  return `Skipping ${dateList(skips.map((s) => s.date))}. No event and no pings${attendance}`;
}

async function unskip(options: Options): Promise<string> {
  const range = saturdaysFrom(options);
  if (!range.ok) return rangeErrorText(range.reason);

  const db = getDb();
  // Read before the delete: once the skip is gone a ping may follow within minutes,
  // so nothing after it should be able to turn this reply into "went wrong".
  const eventDates = await listDatesWithEvent(db, range.dates);
  const cleared = await clearOpSkips(db, range.dates);
  if (cleared.length === 0) {
    return `Nothing changed: ${dateList(range.dates)} ${range.dates.length === 1 ? "was" : "were"} not being skipped.`;
  }

  const lines = [
    `The op is back on for ${dateList(cleared)}. Anything already overdue, ` +
      `the @everyone ping included, goes out within a few minutes.`,
  ];
  const withEvent = eventDates.filter((date) => cleared.includes(date));
  if (withEvent.length > 0) {
    lines.push(
      `The bot already created an event for ${dateList(withEvent)}. If that ` +
        `was deleted it will not make another, so create and announce that ` +
        `one by hand.`,
    );
  }
  return lines.join("\n");
}

function saturdaysFrom(options: Options): SaturdayRange {
  const config = getOpStartConfig();
  return upcomingSaturdays(
    {
      from: optionValue(options, "from"),
      to: optionValue(options, "to"),
      now: new Date(),
    },
    {
      timeZone: config.OP_TIMEZONE,
      attendanceStart: config.OP_ATTENDANCE_START,
    },
  );
}

/** Today in the op's timezone, as `op_skip.date` stores it. */
function today(): string {
  return isoDateInZone(new Date(), getOpStartConfig().OP_TIMEZONE);
}

function rangeErrorText(
  reason: Extract<SaturdayRange, { ok: false }>["reason"],
): string {
  switch (reason) {
    case "bad_date":
      return "Dates have to be real days written as YYYY-MM-DD, like 2027-01-02.";
    case "backwards":
      return "The end of that range is before its start.";
    case "no_saturday":
      return (
        "There is no upcoming Saturday in that range. An op that has already " +
        "started cannot be changed."
      );
    case "too_many":
      return `That is more than ${MAX_SKIP_SATURDAYS} Saturdays. Check the year, or do it in parts.`;
  }
}

const dateList = (dates: readonly string[]): string =>
  dates.map((date) => `**${date}**`).join(", ");

/** Discord refuses a message over 2000 characters; a reason may run to 80. */
const LISTED_SKIPS = 12;

/** The `/op skips` reply. */
export function skipListText(
  skips: readonly Pick<OpSkip, "date" | "reason" | "recordAttendance">[],
): string {
  if (skips.length === 0) return "No upcoming Saturdays are being skipped.";
  const lines = skips
    .slice(0, LISTED_SKIPS)
    .map(
      (s) =>
        `- **${s.date}**` +
        (s.reason ? `: ${s.reason}` : "") +
        (s.recordAttendance ? " (attendance still recorded)" : ""),
    );
  if (skips.length > LISTED_SKIPS) {
    lines.push(`...and ${skips.length - LISTED_SKIPS} more.`);
  }
  return ["Skipped Saturdays:", ...lines].join("\n");
}
