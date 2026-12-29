interface UpgradeHoldResponse extends Response {
  json<T = unknown>(): Promise<T>;
}

interface UpgradeHoldSocket {
  readonly readable: ReadableStream;
  readonly writable: WritableStream;
  readonly closed: Promise<void>;
  readonly opened: Promise<{ remoteAddress?: string; localAddress?: string }>;
  readonly upgraded: boolean;
  readonly secureTransport: "on" | "off" | "starttls";
  close(): Promise<void>;
  startTls(options?: { expectedServerHostname?: string }): UpgradeHoldSocket;
}

interface UpgradeHoldFetcher {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<UpgradeHoldResponse>;
  connect(
    address: { hostname: string; port: number } | string,
    options?: {
      secureTransport?: string;
      allowHalfOpen: boolean;
      highWaterMark?: number | bigint;
    },
  ): UpgradeHoldSocket;
}

interface UpgradeHoldAlarmStorage {
  setAlarm(
    scheduledTime: number | Date,
    options?: { allowConcurrency?: boolean; allowUnconfirmed?: boolean },
  ): Promise<void>;
}

/** From the start of a new version until the journal of its upgrade is gone, the
 * site is closed and the upgrade can still go back to a database from before it.
 * Until then nothing in this version begins work by itself: what it posted, paid
 * for or deleted would be unknown to that database. The journal survives a power
 * cut and a restart. Its removal is the last step of an upgrade, and the site
 * opens only after it. */
export interface UpgradeHold { UPGRADE_HOLD?: UpgradeHoldFetcher }
export const UPGRADE_JOURNAL = "web2-upgrade-journal.json";
const ASK_AGAIN_MS = 2000;
// Only the old version can run in these, on its own database, so it works on.
const OLD_VERSION_WORKS = ["starting_predecessor", "prepared", "staged", "stopping", "rolling_back"];

/** True while an upgrade journal holds work, or cannot be proven absent. */
export async function upgradeHeld(env: UpgradeHold): Promise<boolean> {
  if (!env.UPGRADE_HOLD) return false;
  try {
    const answer = await env.UPGRADE_HOLD.fetch("http://upgrade-hold/" + UPGRADE_JOURNAL);
    if (answer.status === 404) {
      await answer.body?.cancel().catch(() => {});
      return false;
    }
    if (answer.ok === false) {
      await answer.body?.cancel().catch(() => {});
      return true;
    }
    const { phase } = await answer.json<{ phase?: unknown }>();
    return !OLD_VERSION_WORKS.includes(phase as string);
  } catch {
    // Only a journal that is certainly gone, or names such a phase, lets work begin.
    return true;
  }
}

/** Ask at the start of every alarm that begins work. A held alarm asks again. */
export async function heldForUpgrade(env: UpgradeHold, storage: UpgradeHoldAlarmStorage) {
  const held = await upgradeHeld(env);
  if (held) await storage.setAlarm(Date.now() + ASK_AGAIN_MS);
  return held;
}
