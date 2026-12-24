// What in Settings waits for the owner. Setup then opens Settings instead of the
// finished page. No SolidJS or DOM imports.
import type { Web2WizardView } from "../../server/web2-setup.ts";
import { ensPageState, ensRowProblem } from "./ens-mirror-model.ts";

export type OwnerNeed = "posting-wallet" | "post-room" | "storage" | "handshake" | "ens" | "ens-publish";

/** Only what the owner can settle. A failed read, a service that does not
 * answer and high network fees pass by themselves; their rows still say so. */
export function ownerNeeds(
  view:
    | Pick<Web2WizardView, "postingWallet" | "postRoom" | "mediaStorage" | "handshake" | "ensMirror" | "ensMirrorDown">
    | undefined,
): OwnerNeed[] {
  if (!view) return [];
  const needs: OwnerNeed[] = [];
  if (view.postingWallet?.balance?.low) needs.push("posting-wallet");
  if (view.postRoom?.low) needs.push("post-room");
  if (view.mediaStorage?.state === "saved" && view.mediaStorage.observation?.outcome === "declined") needs.push("storage");
  if (view.handshake && !view.handshake.redirectRunning) needs.push("handshake");
  const ens = ensPageState(view.ensMirror);
  if (ens && !ens.content) needs.push("ens-publish");
  else if (view.ensMirrorDown || (ens && ensRowProblem(ens))) needs.push("ens");
  return needs;
}
