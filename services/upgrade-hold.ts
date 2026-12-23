/** While the journal of an upgrade is on disk, the site is closed and the
 * upgrade can still go back to a database from before it. Until then nothing in
 * this version begins work by itself: what it posted, paid for or deleted would
 * be unknown to that database. The journal survives a power cut and a restart.
 * Its removal is the last step of an upgrade, and the site opens only after it. */
export interface UpgradeHold { UPGRADE_HOLD?: Fetcher }
export const UPGRADE_JOURNAL = "web2-upgrade-journal.json";
const ASK_AGAIN_MS = 2000;

/** Ask at the start of every alarm that begins work. A held alarm asks again. */
export async function heldForUpgrade(env: UpgradeHold, storage: Pick<DurableObjectStorage, "setAlarm">) {
  if (!env.UPGRADE_HOLD) return false;
  let held = true;
  try {
    const answer = await env.UPGRADE_HOLD.fetch("http://upgrade-hold/" + UPGRADE_JOURNAL, { method: "HEAD" });
    held = answer.status !== 404;
  } catch {
    // Only a journal that is certainly gone lets work begin.
  }
  if (held) await storage.setAlarm(Date.now() + ASK_AGAIN_MS);
  return held;
}
