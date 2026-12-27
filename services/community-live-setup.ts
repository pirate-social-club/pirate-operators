import { LIVE_VERSION, type LiveSetupView } from "../packages/community/live.ts";
import { replayHours } from "./community-live-receipt.ts";

export type StoredLiveSetup = LiveSetupView & { paidOwner?: string };
type SetupScope = { setupId: string; communityId: string; accountId: string };
export type PaidSetupScope = SetupScope & { owner: string };

export function liveSetupKey(communityId: string, id: string) {
  return `live/${communityId}/setup/${id}.json`;
}

export function validSetup(value: StoredLiveSetup | null, expected?: SetupScope): StoredLiveSetup | null {
  if (
    !value ||
    value.schema !== LIVE_VERSION ||
    typeof value.id !== "string" ||
    typeof value.communityId !== "string" ||
    typeof value.accountId !== "string" ||
    typeof value.title !== "string" ||
    // Older setups omit the duration. The host view supplies the fixed replay window.
    (value.replayHours !== undefined && value.replayHours !== replayHours) ||
    typeof value.createdAtMs !== "number"
  )
    return null;
  if (expected && (value.id !== expected.setupId || value.communityId !== expected.communityId ||
    value.accountId !== expected.accountId)) return null;
  return value;
}

/** The saved setup must still belong to the host and writer of the paid order. */
export function setupForOrder(value: StoredLiveSetup | null, order: PaidSetupScope) {
  const setup = validSetup(value, order);
  return setup !== null && setup.paidOwner === order.owner;
}
