import {
  deferredEphemeralReply,
  type Interaction,
  messageEdit,
} from "@7r/discord";
import { hasAdminRole } from "../admin.ts";
import { deferThen, editOriginal } from "./respond.ts";

/**
 * Run an admin-only command: ACK now, check the caller, then `work` with a
 * `reply` that edits the ephemeral answer.
 *
 * The gate is `hasAdminRole` over the roles Discord already put in the
 * interaction payload, so it costs no REST call, and it is the same rule the web
 * page uses. It fails closed on a missing `member`: an interaction from outside a
 * guild has no roles, and "no roles" must never read as "allowed".
 *
 * One wrapper, so that a new admin command cannot be written without the check.
 */
export function adminCommand(
  interaction: Interaction,
  work: (reply: (content: string) => Promise<void>) => Promise<void>,
): Response {
  return deferThen(deferredEphemeralReply(), interaction, async () => {
    const reply = (content: string) =>
      editOriginal(interaction, messageEdit({ content }));

    if (!hasAdminRole(interaction.member?.roles ?? [])) {
      await reply("That command is for admins.");
      return;
    }
    await work(reply);
  });
}
