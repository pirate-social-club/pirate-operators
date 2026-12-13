import { randomUUID } from "node:crypto";
import type { Hex } from "viem";
import {
  canonical,
  hashJson,
  insist,
} from "../../../packages/community/common.ts";
import type { LinuxWeb2Draft } from "../../../packages/community-setup/linux-web2-profile.ts";
import { requireOwnerGrantTime } from "../../../packages/release/owner-grant.ts";
import { requireGrantObservation } from "../../../deploy/linux/web2-publishing-attachment.ts";
import {
  verifyRenewalConsent,
  type RenewalAuthority,
} from "./web2-renewal-consent.ts";
import type { createWeb2SigningJournal } from "./web2-signing-journal.ts";
import type { RenewalAttachmentProof } from "./web2-publishing-renewal.ts";

type Journal = Awaited<ReturnType<typeof createWeb2SigningJournal>>;
type Saved = Awaited<ReturnType<Journal["renewal"]>>;
const conflict = "web2_renewal_conflict";

export function createRenewalAttachment(
  journal: Journal,
  reload: () => Promise<Saved>,
  now: () => number,
) {
  // A retry is a new reviewed action following a read of definite absence.
  // Reopening or losing the reply requires another read, never another write.
  let retry: { attempts: number; retryDigest: Hex } | undefined;

  return async function act(
    attach: boolean,
    body: Record<string, unknown>,
    draft: LinuxWeb2Draft,
    saved: Saved,
    previous: Hex,
    inspect: () => Promise<{
      proof: RenewalAttachmentProof;
      authority: RenewalAuthority;
    }>,
  ) {
    insist(
      saved?.pending && saved.receipt,
      "web2_renewal_consent_required",
      409,
    );
    const { intent, receipt, confirmed } = saved;
    let { attempts } = saved;
    insist(
      body.requestDigest === receipt.requestDigest,
      "web2_owner_review_changed",
      409,
    );
    if (attach) {
      insist(
        !confirmed &&
          (attempts === 0
            ? !Object.hasOwn(body, "retryDigest")
            : retry &&
              retry.attempts === attempts &&
              body.retryDigest === retry.retryDigest),
        conflict,
        409,
      );
    } else insist(attempts > 0, conflict, 409);
    retry = undefined;

    async function fresh() {
      const { proof, authority } = await inspect();
      const state = proof.successorAdmission.state;
      await verifyRenewalConsent(
        intent,
        authority,
        previous,
        receipt,
        undefined,
      );
      // The controller check awaits RPC. Repeat the paired observations and
      // authority check, then compare the exact local chain before proceeding.
      const latest = await inspect();
      insist(
        canonical(await reload()) === canonical({ ...saved, attempts }) &&
          requireGrantObservation(
            latest.proof.successorAdmission,
            intent.selection,
          ).state === state,
        conflict,
        409,
      );
      requireOwnerGrantTime(intent.selection.grant, now());
      return latest.proof;
    }

    const initial = await fresh();
    if (initial.successorAdmission.state === "absent") {
      insist(!confirmed, conflict, 409);
      if (!attach) {
        const retryDigest = hashJson({
          consentDigest: receipt.digest,
          attempts,
          nonce: randomUUID(),
        });
        retry = { attempts, retryDigest };
        return { retryDigest };
      }
      await journal.retainAttachment(
        intent,
        receipt,
        attempts,
        "attaching",
        now,
      );
      attempts++;
      await reload();
      const ready = await fresh();
      insist(ready.successorAdmission.state === "absent", conflict, 409);
      const result = await ready.attach(
        intent.selection.selectionDigest,
        structuredClone(draft),
      );
      insist(
        requireGrantObservation(result, intent.selection).state === "attached",
        "web2_renewal_unsettled",
        409,
      );
      // A successful reply alone cannot confirm B.
      insist(
        (await fresh()).successorAdmission.state === "attached",
        "web2_renewal_unsettled",
        409,
      );
    } else {
      // Never adopt an attachment without a matching local dispatch fence.
      insist(
        !attach &&
          attempts > 0 &&
          initial.successorAdmission.state === "attached",
        conflict,
        409,
      );
    }
    if (!confirmed) {
      await journal.retainAttachment(
        intent,
        receipt,
        attempts,
        "attached",
        now,
      );
      const retained = await reload();
      insist(
        retained?.confirmed && retained.attempts === attempts,
        conflict,
        409,
      );
      requireOwnerGrantTime(intent.selection.grant, now());
    }
  };
}
