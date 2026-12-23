/** From the start of a new version until the journal of its upgrade is gone, the
 * site is closed and the upgrade can still go back to a database from before it.
 * Until then nothing in this version begins work by itself: what it posted, paid
 * for or deleted would be unknown to that database. The journal survives a power
 * cut and a restart. Its removal is the last step of an upgrade, and the site
 * opens only after it. In every earlier phase only the old version can run, on
 * its own database, and it goes on with its work. */
export interface UpgradeHold { UPGRADE_HOLD?: Fetcher }
export const UPGRADE_JOURNAL = "web2-upgrade-journal.json";
const ASK_AGAIN_MS = 2000;

/** Ask at the start of every alarm that begins work. A held alarm asks again. */
export async function heldForUpgrade(env: UpgradeHold, storage: Pick<DurableObjectStorage, "setAlarm">) {
  if (!env.UPGRADE_HOLD) return false;
  let held = true;
  try {
    const answer = await env.UPGRADE_HOLD.fetch("http://upgrade-hold/" + UPGRADE_JOURNAL);
    if (answer.status === 404) held = false;
    else {
      const { phase } = await answer.json<{ phase?: unknown }>();
      held = typeof phase !== "string" || phase === "starting" || phase === "completed";
    }
  } catch {
    // Only a journal that is certainly gone, or certainly earlier, lets work begin.
  }
  if (held) await storage.setAlarm(Date.now() + ASK_AGAIN_MS);
  return held;
}
