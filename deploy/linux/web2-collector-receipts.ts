import { canonical, hashJson, insist, object } from "../../packages/community/common.ts";
import type { Web2PrivatePracticeActivation } from "../../packages/community/web2-private-practice-activation.ts";
import type { Web2PublishingActivation } from "../../packages/community/web2-publishing-activation.ts";
import { hash, rawDigest } from "./backend-state.ts";
import { recordedLifetime, type ContainerInstance } from "./container-lifetime.ts";
import { profileDigest } from "./profile-canonical.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";

const changed = "web2_collector_receipt_mismatch";

interface Applied<T> {
  verified: T;
  applied: string;
  // Only an independent pin of these exact bytes, never derived on read.
  retainedSha256?: string;
}

function practiceFields(body: Web2PrivatePracticeActivation, restartElapsedMs: unknown) {
  insist(typeof restartElapsedMs === "number" && Number.isSafeInteger(restartElapsedMs) &&
    restartElapsedMs >= 0, changed, 409);
  const { configurationRevision, activationTransactionHash, learningRecords,
    danceVerdicts, danceOwnerContextExpiresAtSeconds } = body;
  return {
    configurationRevision, activationTransactionHash, learningRecords, restartElapsedMs,
    ...(danceVerdicts === undefined ? {} : { danceVerdicts }),
    ...(danceOwnerContextExpiresAtSeconds === undefined ? {} : { danceOwnerContextExpiresAtSeconds }),
  };
}

/**
 * Compare settled bytes only. Under the host guard, independently establish
 * the original plan, selection, signed bodies verified against that plan,
 * and running instances in signed target order. Exclude unfinished restarts
 * and verify applicable renewal, upgrade and recovery evidence separately.
 * This comparison cannot establish what a child loaded or authorize dispatch.
 */
export function compareSettledCollectorReceipts({
  originalPlan, running, publishing, practice,
}: {
  originalPlan: Web2InstallPlan;
  running: readonly ContainerInstance[];
  publishing: Applied<Web2PublishingActivation>;
  practice: "unselected" | Applied<Web2PrivatePracticeActivation>;
}): void {
  insist(Array.isArray(running) && running.length > 0 &&
    new Set(running.map(row => row.key)).size === running.length &&
    new Set(running.map(row => row.id)).size === running.length &&
    running.every(({ key, id }) => typeof key === "string" && key.length > 0 &&
      typeof id === "string" && rawDigest(id)), changed, 409);

  const { planId, installationId, generation } = originalPlan;
  const planDigest = profileDigest(originalPlan);
  const draftDigest = hashJson(originalPlan.draft);

  function receipt(
    { verified, applied, retainedSha256 }: Applied<Web2PublishingActivation | Web2PrivatePracticeActivation>,
    kind: "publishing" | "private-practice",
  ) {
    insist(verified?.schema === `pirate.web2-${kind}-activation/1` &&
      verified.planId === planId && verified.installationId === installationId &&
      verified.generation === generation && verified.draftDigest === draftDigest &&
      typeof applied === "string" &&
      (retainedSha256 === undefined || retainedSha256 === hash(applied)), changed, 409);

    const value = object(JSON.parse(applied));
    const rows = value.containers;
    insist(Array.isArray(rows) && recordedLifetime(rows, running) !== null, changed, 409);
    const containers = running.map(({ key, id }, i) => ({ key, id, startedAt: rows[i].startedAt }));
    const field = kind === "publishing" ? "privatePracticeActivationDigest" : "publishingActivationDigest";
    const pin = value[field];
    insist(pin === undefined || (typeof pin === "string" && rawDigest(pin)), changed, 409);
    const activationDigest = profileDigest(verified);
    insist(applied === canonical({
      schema: `pirate.web2-${kind}-activation-applied/1`,
      planId, planDigest, activationDigest, containers,
      ...(pin === undefined ? {} : { [field]: pin }),
      ...(verified.schema === "pirate.web2-private-practice-activation/1"
        ? practiceFields(verified, value.restartElapsedMs) : {}),
    }) + "\n", changed, 409);
    return { containers, activationDigest, pin };
  }

  const pub = receipt(publishing, "publishing");
  if (practice === "unselected") {
    insist(pub.pin === undefined, changed, 409);
    return;
  }
  const pp = receipt(practice, "private-practice");
  const order = recordedLifetime(pub.containers, pp.containers);
  const reverse = recordedLifetime(pp.containers, pub.containers);
  insist(order !== null || reverse !== null, changed, 409);

  // Only the earlier row can predate the current companion. Publishing may
  // have been installed alone. A stale link needs the retained row even if
  // the last promotion names a different predecessor after multiple renewals.
  if (pub.pin !== pp.activationDigest)
    insist(order === "earlier" && (pub.pin === undefined || publishing.retainedSha256 !== undefined), changed, 409);
  if (pp.pin !== pub.activationDigest)
    insist(reverse === "earlier" && practice.retainedSha256 !== undefined, changed, 409);
}
