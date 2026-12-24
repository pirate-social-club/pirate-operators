import { CommunityError } from "../packages/community/common.ts";
import type { UpgradeHold } from "./upgrade-hold.ts";

/** A community came back from a copy, and what the lost server did after that
 * copy is not known here. The owner releases each of these in the Wizard. */
export const RETURN_HOLD = "web2-return-hold.json";
export interface ReturnHold {
  schema: "pirate.community-return-hold/1";
  broadcasts: boolean; drawings: boolean; payouts: boolean;
}
export type HeldWork = "broadcasts" | "drawings" | "payouts";

/** Only a missing file, or one that says so, releases the work. */
export async function heldAfterReturn(env: UpgradeHold, work: HeldWork) {
  if (!env.UPGRADE_HOLD) return false;
  try {
    const answer = await env.UPGRADE_HOLD.fetch("http://upgrade-hold/" + RETURN_HOLD);
    if (answer.status === 404) return false;
    const hold = await answer.json<Partial<ReturnHold>>();
    return hold.schema !== "pirate.community-return-hold/1" || hold[work] !== false;
  } catch {
    return true;
  }
}
export async function requireReleased(env: UpgradeHold, work: HeldWork) {
  if (await heldAfterReturn(env, work)) throw new CommunityError(`community_return_${work}_held`, 409);
}
