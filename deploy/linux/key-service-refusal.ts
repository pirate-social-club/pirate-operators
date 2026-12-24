import { CommunityError } from "../../packages/community/common.ts";

/** The key service answered and refused. It is not away, so asking it again at once does not help. */
export class KeyServiceRefused extends CommunityError {}

/** Checks of the install plan against the signed files of this server. The others in
 * web2-plan-signing.ts depend on the chain, the clock or a step that can still follow. */
const LASTING_PLAN = `
  private_path_invalid practice_binding_unexpected practice_secret_unexpected practice_actor_unexpected
  practice_payment_token_missing practice_binding_repeated practice_binding_count_changed
  practice_binding_changed practice_secret_repeated practice_secret_count_changed practice_secret_changed
  practice_actor_repeated practice_actor_count_changed practice_actor_changed practice_role_missing
  practice_state_root_changed release_roles_changed practice_module_missing practice_role_unexpected
  practice_state_root_unexpected draft_changed registration_authority_changed
  registration_authority_invalid enrollment_commitment_changed policy_changed practice_selected_twice
  evidence_unknown policy_missing runtime_unknown release_changed policy_digest_changed
  policy_record_missing full_release_changed successor_policy_missing successor_practice_missing
  community_changed community_not_pinned pinned_community_changed dance_community_changed
  template_community_not_pinned original_changed activation_changed original_missing return_not_permitted
  successor_release_missing template_release_changed successor_release_changed
  registration_transaction_changed receipt_transaction_changed receipt_block_changed
  receipt_block_hash_changed registration_witness_changed registration_transaction_invalid
`.trim().split(/\s+/).map((name) => "web2_plan_" + name);
/** These stay until somebody changes the files on the server. */
const LASTING = new Set(["install_handover_required", "install_receiver_changed", "install_role_changed", "install_delivery_changed",
  "key_ref_denied", "profile_signing_denied", "web2_record_signing_denied", "web2_agent_bootstrap_changed", "web2_signing_handoff_changed", ...LASTING_PLAN]);
export const refusalText = (code: string) => code === "web2_plan_return_not_permitted"
  // Setup writes the permit of a return, or says why it belongs to another server.
  ? `This server isn’t allowed to bring the community back yet. Trying again won’t help. Ask the administrator to run setup on this server again and give them this code: ${code}`
  : LASTING.has(code)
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
