// What in Settings waits for the owner. Setup then opens Settings instead of the
// finished page. No SolidJS or DOM imports.
import type { Web2WizardView } from "../../server/web2-setup.ts";
import { ensPageState, ensRowProblem } from "./ens-mirror-model.ts";
import { storageRowStatus } from "./storage-status.ts";

export type OwnerNeed = "posting-wallet" | "post-room" | "backup-copy" | "storage" | "speech" | "handshake" | "ens" | "ens-publish" | "coin-upkeep";

/** Only what the owner can settle. The last check of a key is kept until the
 * owner checks again, so a Filebase that did not answer waits for them too. A
 * balance that could not be read is read again, and high network fees pass by
 * themselves; the wallet's row still says so. */
export function ownerNeeds(
  view:
    | Pick<Web2WizardView, "postingWallet" | "postRoom" | "backupCopy" | "mediaStorage" | "speechCredential" | "handshake" | "ensMirror" | "ensMirrorDown" | "coinUpkeep">
    | undefined,
): OwnerNeed[] {
  if (!view) return [];
  const needs: OwnerNeed[] = [];
  if (view.postingWallet?.balance?.low) needs.push("posting-wallet");
  if (view.postRoom?.low) needs.push("post-room");
  if (view.backupCopy?.overdue) needs.push("backup-copy");
  if (view.mediaStorage && storageRowStatus(view.mediaStorage).warning) needs.push("storage");
  const speech = view.speechCredential;
  if (speech?.state === "saved" && (speech.definitiveObservation ?? speech.observation)?.outcome === "declined")
    needs.push("speech");
  if (view.handshake && !view.handshake.redirectRunning) needs.push("handshake");
  const ens = ensPageState(view.ensMirror);
  if (ens && !ens.content) needs.push("ens-publish");
  else if (view.ensMirrorDown || (ens && ensRowProblem(ens))) needs.push("ens");
  if (
    view.coinUpkeep?.status === "key-missing" ||
    view.coinUpkeep?.returnCheck === "coin-found-key-matches" ||
    (view.coinUpkeep?.status === "live" && view.coinUpkeep.copyNeededAfterLaunch)
  ) {
    needs.push("coin-upkeep");
  }
  return needs;
}
