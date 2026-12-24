import assert from "node:assert/strict";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import type { Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { createJSON, privateDirectory, syncDirectory } from "./backend-state.ts";
import { otherSites, type OtherSite } from "./community-return-other-site.ts";
import { readReturnedPlan, replaceReturnedPlan, type CommunityReturn, type ReturnMigrationPlan } from "./community-return-plan.ts";
import { settleCommunity, settleOperator, settleTelegram } from "./community-return-settle.ts";
import { openSqliteD1 } from "./d1-sqlite.ts";
import { readPrivateJSON, readPrivateText, type SignedRecord } from "./installed-records.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const optional = <T>(value: Promise<T>) => value.catch((error: unknown) => { if (missing(error)) return undefined; throw error; });

/** Payouts, drawings and broadcasts stay held on the open site until the owner
 * releases them. It is written before the start block goes. */
export const RETURN_HOLD = "community-return-hold.json";
export interface ReturnHold {
  schema: "pirate.community-return-hold/1";
  broadcasts: boolean; drawings: boolean; payouts: boolean;
}

async function databases(root: string) {
  const names = await optional(readdir(root, { recursive: true, withFileTypes: true })) ?? [];
  return names.filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite")).map((entry) => join(entry.parentPath, entry.name)).sort();
}
function hasPlan(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return ["native_application_original", "application_identity"].every((table) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined);
  } finally { db.close(); }
}
/** The old bot's token is not here, so it is not connected. Its number stays used,
 * and the next connection takes over the members' chats. */
async function disconnectBot(state: string, now: number) {
  const file = join(state, "wizard/telegram-bot/state.json");
  const bot = await optional(readPrivateJSON<{ schema: string; state: string; generation: number; lastAllocatedGeneration?: number; botId?: string }>(file, 65536));
  if (!bot || bot.state === "disconnected") return false;
  assert(bot.schema === "pirate.web2-telegram-setup/1" && Number.isSafeInteger(bot.generation), "community_return_telegram_invalid");
  const part = file + ".returning";
  await rm(part, { force: true });
  await writeFile(part, JSON.stringify({ schema: bot.schema, state: "disconnected", generation: bot.generation,
    lastAllocatedGeneration: Math.max(bot.generation, bot.lastAllocatedGeneration ?? 0), disconnectedAt: now, updatedAt: now }) + "\n",
  { mode: 0o600, flag: "wx", flush: true });
  await rename(part, file);
  await syncDirectory(join(state, "wizard/telegram-bot"));
  return true;
}

/** The last part of a return, right before the first start: the owner has signed
 * the new plan, and no container exists. Every step can run again after a cut.
 * The start block goes last. Without that block this does nothing. */
export async function finishCommunityReturn(input: {
  state: string; plans: string; maintenance: string;
  /** The original that this machine's setup wrote and signed. */
  plan: string; migrationPlan: ReturnMigrationPlan; hostFingerprint: string;
  site: OtherSite;
  /** The chain's next transaction number of the operator account. */
  operatorNonce(): Promise<number>;
  assertStopped(): Promise<void>;
  /** Asks the chain too, so it fails without a network. */
  assertApproved(plan: Web2NativeOriginal): Promise<void>;
  now?: () => number;
}) {
  const { state, maintenance } = input, now = (input.now ?? Date.now)();
  await privateDirectory(maintenance);
  const guardFile = join(maintenance, "maintenance-guard.json"), returned = join(state, "returned");
  const guard = await optional(readPrivateJSON<{ schema: string; copySha256: string }>(guardFile, 65536));
  if (guard?.schema !== RETURN_GUARD) return null; // Any other guard stops the start itself.
  const placed = await optional(readPrivateJSON<{ copySha256: string }>(join(returned, "placed.json"), 16 * 1024 ** 2));
  assert(placed?.copySha256 === guard.copySha256, "community_return_not_placed");
  const permit = await readPrivateJSON<SignedRecord<CommunityReturn>>(join(input.plans, "web2-return.json"));
  assert(permit.body.copySha256 === guard.copySha256, "community_return_other_copy");
  await input.assertStopped();

  const own = (await databases(join(state, "data/db"))).filter(hasPlan);
  assert(own.length === 1, "community_return_database_not_one");
  const db = openSqliteD1(own[0]!);
  try {
    // Kept before anything changes, and never written again.
    const d1 = db as unknown as D1Database, keptFile = join(returned, "plan.json");
    if (!await optional(readFile(keptFile))) await createJSON(returned, "plan", await readReturnedPlan(d1));
    const kept = JSON.parse(await readPrivateText(keptFile, 16 * 1024 ** 2)) as { digest: string; original: string };
    const checked = async () => {
      const others = await otherSites(input.site);
      assert(!others.length, "community_return_old_site_answers");
    };
    await checked();
    const nonce = await input.operatorNonce();
    const community = settleCommunity(own[0]!, now);
    const telegram = (await databases(join(state, "data/telegram"))).map((file) => settleTelegram(file, now));
    for (const file of await databases(join(state, "data/operator"))) settleOperator(file, nonce);
    const botDisconnected = await disconnectBot(state, now);
    const { replaced } = await replaceReturnedPlan({ db: d1, permit, plan: input.plan, migrationPlan: input.migrationPlan,
      hostFingerprint: input.hostFingerprint, kept, assertStopped: input.assertStopped,
      assertApproved: async (plan) => { await input.assertApproved(plan); await checked(); } });
    const hold: ReturnHold = { schema: "pirate.community-return-hold/1", broadcasts: true, drawings: true, payouts: true };
    if (!await optional(readFile(join(maintenance, RETURN_HOLD)))) await createJSON(maintenance, RETURN_HOLD.slice(0, -5), hold);
    await rm(guardFile);
    await syncDirectory(maintenance);
    return { replaced, ...community, telegram, botDisconnected };
  } finally { db.close(); }
}
