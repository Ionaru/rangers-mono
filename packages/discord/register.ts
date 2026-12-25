import { createInterface } from "node:readline/promises";
import { getDiscordConfig, loadAll } from "@7r/config";
import type { DiscordConfig } from "@7r/config";
import { discordJson, type DiscordRestOptions } from "./rest.ts";
import { ALL_COMMANDS, type CommandDefinition } from "./commands.ts";

/**
 * Register `7R_Bot`'s slash commands.
 *
 *   pnpm commands:register                    # prints both scopes, writes nothing
 *   pnpm commands:register --apply            # asks, then bulk-PUTs the guild scope
 *   pnpm commands:register --apply --yes      # does not ask: what the deploy runs
 *   pnpm commands:register --apply --clear-global  # also clears global
 *
 * Two things here are destructive, and neither is reversible by re-running, so
 * the default is read-only and the write is confirmed at the terminal (there is
 * no admin UI: ADR 0009). `--yes` is the exception, for the deploy (cd.yaml): the
 * guild scope is exactly `ALL_COMMANDS`, which was reviewed when it was merged.
 * It never covers `--clear-global`, which wipes commands no code describes.
 *
 * **A bulk PUT replaces the entire scope it targets.** Registering the guild
 * scope drops any surviving guild-scoped `/loa` for free, which is what we want
 * (there is no LOA in this system: ADR 0010). It writes GUILD-scoped, not
 * global: guild commands propagate instantly, and a stale command can be cleared
 * by the same bulk PUT. A *global* `/loa` cannot be cleared by a guild PUT and
 * would survive to be routed at our endpoint with no handler behind it, so this
 * lists the global scope too and refuses to touch it without `--clear-global`.
 *
 * Application id is `DISCORD_CLIENT_ID` (the schema says so: one application
 * serves OAuth login and command registration).
 */

interface RegisteredCommand {
  id: string;
  name: string;
  description: string;
  type: number;
}

function listGlobal(
  auth: DiscordRestOptions,
  appId: string,
): Promise<RegisteredCommand[]> {
  return discordJson<RegisteredCommand[]>(
    auth,
    `/applications/${appId}/commands`,
  );
}

function listGuild(
  auth: DiscordRestOptions,
  appId: string,
  guildId: string,
): Promise<RegisteredCommand[]> {
  return discordJson<RegisteredCommand[]>(
    auth,
    `/applications/${appId}/guilds/${guildId}/commands`,
  );
}

function names(commands: { name: string }[]): string {
  return commands.length === 0
    ? "(none)"
    : commands.map((c) => `/${c.name}`).join(", ");
}

/**
 * Ask a yes/no question at the terminal. A headless run (stdin is not a TTY:
 * `echo |`, CI) answers "no" without reading, so nothing is written unattended
 * unless `--yes` said so explicitly.
 */
async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } catch (error) {
    // Ctrl-D or Ctrl-C at the prompt closes the interface and rejects the
    // question with an AbortError; that is a "no", as Deno's confirm() took EOF.
    if (error instanceof Error && error.name === "AbortError") return false;
    throw error;
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const clearGlobal = args.includes("--clear-global");
  const yes = args.includes("--yes");
  if (yes && clearGlobal) {
    console.error("--clear-global has to be confirmed by hand: drop --yes.");
    return 1;
  }

  const [discord] = loadAll<[DiscordConfig]>([getDiscordConfig]);
  const appId = discord.DISCORD_CLIENT_ID;
  const guildId = discord.DISCORD_GUILD_ID;
  const auth: DiscordRestOptions = { botToken: discord.DISCORD_BOT_TOKEN };

  // ------------------------------------------------ what is registered now

  const [globalNow, guildNow] = await Promise.all([
    listGlobal(auth, appId),
    listGuild(auth, appId, guildId),
  ]);

  console.log("currently registered:");
  console.log(`  global : ${names(globalNow)}`);
  console.log(`  guild  : ${names(guildNow)}`);
  console.log();
  console.log("this will PUT the guild scope to:");
  console.log(`  guild  : ${names(ALL_COMMANDS)}`);

  const droppedFromGuild = guildNow
    .filter((c) => !ALL_COMMANDS.some((k) => k.name === c.name))
    .map((c) => `/${c.name}`);
  if (droppedFromGuild.length > 0) {
    console.log(
      `\n  the bulk PUT DROPS from the guild scope: ${droppedFromGuild.join(
        ", ",
      )}`,
    );
  }

  if (globalNow.length > 0) {
    console.log(
      `\nNOTE: ${globalNow.length} GLOBAL command(s) exist: ${names(
        globalNow,
      )}.` +
        "\n  A guild PUT cannot touch them. If a stale /loa is global, re-run with" +
        "\n  --clear-global to wipe the global scope as well.",
    );
  }

  if (!apply) {
    console.log(
      "\n--- dry run. Nothing was registered. Pass --apply to do it. ---",
    );
    return 0;
  }

  // ------------------------------------------------ confirm, then write

  // confirm() needs a TTY; a headless run answers "no" and writes nothing, which
  // is the right default for a destructive action a human is meant to review.
  if (!yes && !(await confirm("\nApply this registration?"))) {
    console.log("Not confirmed. Nothing was registered.");
    return 0;
  }

  await putGuild(auth, appId, guildId, ALL_COMMANDS);
  console.log(
    `\nRegistered ${ALL_COMMANDS.length} guild command(s): ${names(
      ALL_COMMANDS,
    )}.`,
  );

  if (clearGlobal) {
    await putGlobal(auth, appId, []);
    console.log("Cleared the global command scope.");
  }

  console.log(
    "\nNext: set the Interactions Endpoint URL on the 7R_Bot application to" +
      "\n  <PUBLIC_BASE_URL>/api/discord/interactions" +
      "\n  Discord PINGs it and refuses to save unless the signature check passes.",
  );
  return 0;
}

function putGuild(
  auth: DiscordRestOptions,
  appId: string,
  guildId: string,
  commands: CommandDefinition[],
): Promise<unknown> {
  return discordJson(
    auth,
    `/applications/${appId}/guilds/${guildId}/commands`,
    { method: "PUT", body: JSON.stringify(commands) },
  );
}

function putGlobal(
  auth: DiscordRestOptions,
  appId: string,
  commands: CommandDefinition[],
): Promise<unknown> {
  return discordJson(auth, `/applications/${appId}/commands`, {
    method: "PUT",
    body: JSON.stringify(commands),
  });
}

if (import.meta.main) {
  const code = await main();
  if (code > 0) process.exit(code);
}
