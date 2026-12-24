/** Whether the stored bytes of a post that may be lost go out again outside its
 * ordinary run. The one place that decides it. It reads nothing and sends
 * nothing: `resendStored` checks what the chain and the journal say. */
export type ResendDecision =
  /** The contract accepts only the present configuration, so it refuses these
   * bytes. That uses up the nonce they hold. */
  | { kind: "send"; reason: "configuration_outdated" }
  /** They own the open nonce, and the chain does not have them. */
  | { kind: "send"; reason: "nonce_open" }
  | {
      kind: "wait";
      reason: "permission_ended" | "configuration_behind" | "ordinary_run";
    }
  /** Named in the log and never sent again. */
  | { kind: "never"; code: string };

export function resendDecision(input: {
  /** From the signed bytes. */
  signedRevision: bigint;
  /** From the Directory at a confirmed block. */
  presentRevision: bigint;
  /** The owner's present permission to post, in seconds. */
  permission: { validFrom: number; expiresAt: number } | undefined;
  now: number;
  /** Asked for a nonce that these bytes own, whatever the post's record says. */
  claimed?: boolean;
}): ResendDecision {
  const { signedRevision, presentRevision, permission, now, claimed } = input;
  // Nobody can post without a permission, so a held nonce blocks nothing yet.
  if (!permission || now < permission.validFrom || now >= permission.expiresAt)
    return { kind: "wait", reason: "permission_ended" };
  // A node that lags behind proves nothing.
  if (signedRevision > presentRevision)
    return { kind: "wait", reason: "configuration_behind" };
  if (signedRevision < presentRevision)
    return { kind: "send", reason: "configuration_outdated" };
  // Every check was made before the claim, and the network may have had them.
  if (claimed) return { kind: "send", reason: "nonce_open" };
  // The same configuration: these bytes could still post.
  return { kind: "wait", reason: "ordinary_run" };
}
