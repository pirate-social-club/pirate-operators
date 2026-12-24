import { CommunityError } from "../../packages/community/common.ts";

/** The key service answered and refused. It is not away, so asking it again at once does not help. */
export class KeyServiceRefused extends CommunityError {}

/** These stay until somebody changes the files on the server. */
const LASTING = new Set(["install_handover_required", "install_receiver_changed", "install_role_changed", "install_delivery_changed",
  "key_ref_denied", "profile_signing_denied", "web2_record_signing_denied", "web2_agent_bootstrap_changed", "web2_signing_handoff_changed"]);
export const refusalText = (code: string) => LASTING.has(code)
  ? `The server’s key service refused this step. Trying again won’t help. Give the administrator this code: ${code}`
  : `The server’s key service refused this step. Try again. If this message returns, give the administrator this code: ${code}`;

/** A code of our own, or nothing. Every other message can hold a value, a path or part of a key. */
export function refusalOf(error: unknown): { code: string; status: number } | undefined {
  if (!(error instanceof Error)) return undefined;
  // assert.equal() adds the compared values on the lines after its code.
  const code = error instanceof CommunityError ? error.code : error.message.split("\n", 1)[0]!;
  if (code.length > 80 || !/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(code)) return undefined;
  return { code, status: error instanceof CommunityError ? error.status : 409 };
}
/** The client's side of the same. */
export function refused(value: unknown) {
  const { code, status } = (value ?? {}) as { code?: unknown; status?: unknown };
  return typeof code === "string" && refusalOf(new Error(code))?.code === code && Number.isInteger(status) &&
    Number(status) >= 400 && Number(status) < 600 ? new KeyServiceRefused(code, Number(status)) : new Error("key_channel_protocol");
}
