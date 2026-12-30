import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { web2NativeOriginal, type Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { createJSON, privateDirectory, syncDirectory } from "./backend-state.ts";
import { validDigest } from "../../services/return-marker.ts";
import { RETURN_HOLD, type ReturnHold } from "../../services/return-hold-file.ts";
import { copiedReleaseNote } from "./community-return-files.ts";
import { otherSites, type OtherSite } from "./community-return-other-site.ts";
import { checkReturnCutover, checkReturnRelease, committedReturnPlan, otherReleaseError, readReturnedPlan, replaceReturnedPlan, type CommunityReturn, type ReturnMigrationPlan, type ReturnReleaseWarning } from "./community-return-plan.ts";
import { closedPaidOrders } from "./web2-live-paid-release.ts";
import { holdReturnedProfileText } from "./community-return-profile-text.ts";
import { settleCommunity, settleOperator, settlePinJournal, settleTelegram, type PaidLiveNow } from "./community-return-settle.ts";
import { openSqliteD1 } from "./d1-sqlite.ts";
import { readPrivateJSON, readPrivateText, type SignedRecord } from "./installed-records.ts";
import { assertStartAllowed, RETURN_GUARD } from "./maintenance-guard.ts";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const optional = <T>(value: Promise<T>) => value.catch((error: unknown) => { if (missing(error)) return undefined; throw error; });

/** What setup read before it placed the copy, in `returned/site.json`. */
export interface ReturnedSite {
  schema: "pirate.community-return-site/1";
  hostname: string;
  /** This server's public addresses, and the lost one's as a person typed them. */
  own: string[]; old: string[];
  /** The accounts whose keys are in the copy, with the chain's transaction count. */
  accounts: Record<string, { address: string; transactions: number }>;
  /** Milliseconds. The counts are compared again after some minutes. */
  readAt: number;
}
const APART = 5 * 60_000;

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
export async function returnedDatabase(folder: string) {
  const own = (await databases(folder)).filter(hasPlan);
  assert(own.length === 1, "community_return_database_not_one");
  return own[0]!;
}
export async function replacePrivate(file: string, value: object) {
  const part = file + ".returning";
  await rm(part, { force: true });
  await writeFile(part, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx", flush: true });
  await rename(part, file);
  await syncDirectory(dirname(file));
}
/** The old bot's token is not here, so it is not connected. Its number stays used,
 * and the next connection takes over the members' chats. */
async function disconnectBot(state: string, now: number) {
  const file = join(state, "wizard/telegram-bot/state.json");
  const bot = await optional(readPrivateJSON<{
    schema: string;
    state: string;
    generation: number;
    lastAllocatedGeneration?: number;
    lastActive?: { generation: number; botId: string };
    pendingCandidate?: { generation?: number };
    sameBotBackupGenerations?: number[];
    pendingCleanup?: { generation?: number };
    pendingCleanups?: { generation?: number }[];
  }>(file, 65536));
  if (!bot) return false;
  const hasUnsettled = Boolean(bot.pendingCandidate || bot.pendingCleanup || bot.pendingCleanups?.length);
  if (bot.state === "disconnected" && !hasUnsettled) return false;
  assert(bot.schema === "pirate.web2-telegram-setup/1" && Number.isSafeInteger(bot.generation), "community_return_telegram_invalid");
  const highest = Math.max(
    bot.generation,
    bot.lastAllocatedGeneration ?? 0,
    bot.pendingCandidate?.generation ?? 0,
    ...(bot.sameBotBackupGenerations ?? []),
    bot.pendingCleanup?.generation ?? 0,
    ...(bot.pendingCleanups?.map((entry) => entry.generation ?? 0) ?? []),
  );
  // A declined rotation can leave the journal on an earlier generation.
  const lastActive = bot.state === "disconnected" ? bot.lastActive : undefined;
  const at = Math.floor(now / 1000);
  await replacePrivate(file, { schema: bot.schema, state: "disconnected", generation: bot.generation,
    lastActive: lastActive && { generation: lastActive.generation, botId: lastActive.botId },
    lastAllocatedGeneration: highest, disconnectedAt: at, updatedAt: at });
  return true;
}

interface ReturnInput {
  maintenance: string; plans: string;
  /** The folders of the stores, as the signed release names them. */
  stores: { database: string; objects?: string; telegram?: string; operator?: string };
  /** The original that this machine's setup wrote and signed. */
  plan: string; hostFingerprint: string;
  /** With paid Live, as the signed release names them. */
  live?: Pick<PaidLiveNow, "paidOwner" | "hostWallet" | "private">;
  /** Read only for a return. */
  migrationPlan(): Promise<ReturnMigrationPlan>;
  /** The commit of this server's release. */
  sourceHead?: string;
  /** How many transactions the account has sent, from the chain. */
  transactions(address: string): Promise<number>;
  assertStopped(): Promise<void>;
  /** Asks the chain too, so it fails without a network. */
  assertApproved(plan: Web2NativeOriginal): Promise<void>;
  now?: () => number;
  look?: Pick<OtherSite, "addresses" | "port" | "timeoutMs" | "primaryPins">;
}

/** The last part of a return, right before the first start: the owner has signed
 * the new plan, and no container exists. Every step can run again after a cut.
 * The start block goes last. Without that block this does nothing. */
export async function finishCommunityReturn(input: ReturnInput) {
  await privateDirectory(input.maintenance);
  const guard = await optional(readPrivateJSON<{ schema: string; copySha256: string }>(
    join(input.maintenance, "maintenance-guard.json"), 65536));
  if (guard?.schema !== RETURN_GUARD) return null;
  return checkReturn(input, guard);
}

/** Even incomplete evidence needs reconciliation before a first start. */
export async function hasCommunityReturn(plans: string, maintenance: string) {
  const names = await readdir(plans);
  return names.includes("web2-return.json") || names.includes(RETURN_HOLD) ||
    !!await optional(lstat(join(dirname(maintenance), "returned")));
}

/** After guard removal there is no authority to settle or replace anything. */
export async function recheckCommunityReturn(input: ReturnInput) {
  await assertStartAllowed(input.maintenance);
  await checkReturn(input, null);
}

async function checkReturn(input: ReturnInput, guard: { copySha256: string } | null) {
  const { maintenance } = input, state = dirname(maintenance), now = (input.now ?? Date.now)();
  const guardFile = join(maintenance, "maintenance-guard.json"), returned = join(state, "returned");
  assert(basename(maintenance) === "maintenance", "community_return_maintenance_invalid");
  const placed = await optional(readPrivateJSON<{ copySha256: string; copiedAt?: string }>(join(returned, "placed.json"), 16 * 1024 ** 2));
  assert(placed && /^[a-f0-9]{64}$/.test(placed.copySha256) &&
    (!guard || placed.copySha256 === guard.copySha256), "community_return_not_placed");
  const readPermit = () => readPrivateJSON<SignedRecord<CommunityReturn>>(join(input.plans, "web2-return.json"));
  const permit = await readPermit();
  assert(permit.body.copySha256 === placed.copySha256, "community_return_other_copy");
  const checkHold = async () => {
    const hold = await readPrivateJSON<ReturnHold>(join(input.plans, RETURN_HOLD));
    assert(hold.schema === "pirate.community-return-hold/1" && hold.copySha256 === placed.copySha256 &&
      validDigest(hold.returnId), "community_return_hold_changed");
    return hold;
  };
  const siteFile = join(returned, "site.json"), site = await readPrivateJSON<ReturnedSite>(siteFile, 65536);
  assert(site.schema === "pirate.community-return-site/1" && Number.isSafeInteger(site.readAt) &&
    Array.isArray(site.own) && site.own.length > 0 && Array.isArray(site.old) && site.old.length > 0 &&
    [...site.own, ...site.old].every((address) => isIP(address)) && site.accounts.operator &&
    Object.values(site.accounts).every(({ address, transactions }) => typeof address === "string" && address.length > 0 &&
      Number.isSafeInteger(transactions) && transactions >= 0), "community_return_site_invalid");
  const plan = await web2NativeOriginal(input.plan);
  assert(site.hostname === new URL(plan.record.body.draft.origin).hostname, "community_return_other_hostname");
  assert(now - site.readAt >= APART, "community_return_too_early");
  await input.assertStopped();
  const migrationPlan = await input.migrationPlan();
  const releaseNote = await copiedReleaseNote(returned);
  const copyReleaseState = releaseNote.state === "ok" ? undefined : releaseNote.state;

  const own = await returnedDatabase(input.stores.database), db = openSqliteD1(own);
  try {
    // Kept before anything changes, and never written again.
    const d1 = db as unknown as D1Database, keptFile = join(returned, "plan.json");
    const release = await checkReturnRelease(d1, migrationPlan, {
      copyRelease: releaseNote.commit,
      copyReleaseState,
      thisRelease: input.sourceHead,
    });
    if (!release.ok) throw otherReleaseError(release);
    const stored = await readReturnedPlan(d1);
    const replacing = guard && stored.digest === permit.body.originalDigest;
    if (replacing && !await optional(readFile(keptFile))) await createJSON(returned, "plan", stored);
    const kept = JSON.parse(await readPrivateText(keptFile, 16 * 1024 ** 2)) as { digest: string; original: string };
    const target = { db: d1, plan: input.plan, hostFingerprint: input.hostFingerprint, kept };
    // A committed retry cannot mint a replacement hold, even with the guard still up.
    const existing = replacing && !await optional(readFile(join(input.plans, RETURN_HOLD))) ? null : await checkHold();
    const returnId = existing?.returnId ?? randomBytes(32).toString("hex");
    const cutover = { ...target, permit, returnId };
    const checkFiles = async () => {
      assert((await checkHold()).returnId === returnId, "community_return_hold_changed");
      assert.deepEqual(await readPermit(), permit, "community_return_permit_changed");
    };
    const recheck = async () => {
      await checkFiles();
      await committedReturnPlan(cutover);
    };
    const checked = async () => {
      const others = await otherSites({ ...input.look, hostname: site.hostname, own: site.own, old: site.old });
      assert(!others.length, "community_return_old_site_answers");
      // Nothing here has sent yet, so whoever did has the same keys.
      const counts = Object.fromEntries(await Promise.all(Object.entries(site.accounts).map(async ([name, { address }]) =>
        [name, { address, transactions: await input.transactions(address) }] as const)));
      assert(Object.values(counts).every(({ transactions }) => Number.isSafeInteger(transactions) && transactions >= 0),
        "community_return_chain_unreadable");
      if (Object.entries(site.accounts).some(([name, { transactions }]) => counts[name]!.transactions !== transactions)) {
        // The next try compares with these, again after some minutes. So this
        // ends once the old server is destroyed, and never while it still sends.
        await replacePrivate(siteFile, { ...site, accounts: counts, readAt: (input.now ?? Date.now)() });
        assert.fail("community_return_keys_in_use");
      }
    };
    if (!guard) {
      const committed = await committedReturnPlan(cutover);
      await input.assertApproved(committed);
      await checked();
      await input.assertStopped();
      await recheck();
      await assertStartAllowed(maintenance);
      return null;
    }
    await checkReturnCutover(cutover);
    await checked();
    await input.assertApproved(plan); // Before the first change.
    // Keep the same return identity across interrupted settlement, even without Live.
    if (!existing) {
      const hold: ReturnHold = { schema: "pirate.community-return-hold/1", copySha256: guard.copySha256,
        returnId, ...(placed.copiedAt && { copiedAt: placed.copiedAt }) };
      await createJSON(input.plans, RETURN_HOLD.slice(0, -5), hold);
    }
    await checkFiles();
    if (!replacing) await committedReturnPlan(cutover);
    const closed = input.live && input.stores.objects
      ? await closedPaidOrders(own, input.stores.objects, permit.body.durableScope, now, maintenance) : [];
    const community = settleCommunity(own, now, input.live && { ...input.live, copySha256: guard.copySha256, closed }, returnId);
    holdReturnedProfileText(own);
    const telegram = (input.stores.telegram ? await databases(input.stores.telegram) : []).map((file) => settleTelegram(file, now));
    for (const file of input.stores.operator ? await databases(input.stores.operator) : []) settleOperator(file, site.accounts.operator.transactions);
    const pinJournal = join(state, "wizard/community-pin-journal/pin-journal.sqlite");
    if (existsSync(pinJournal)) settlePinJournal(pinJournal);
    const botDisconnected = await disconnectBot(state, now);
    const { replaced, releaseWarning } = await replaceReturnedPlan({ ...cutover, migrationPlan,
      copyRelease: releaseNote.commit, copyReleaseState, thisRelease: input.sourceHead,
      assertStopped: input.assertStopped,
      assertApproved: async (plan) => { await input.assertApproved(plan); await checked(); } });
    // A retry with the new plan already committed skips the precommit checks.
    // Recheck on both paths while the guard still blocks ordinary startup.
    await input.assertStopped();
    await input.assertApproved(await web2NativeOriginal(input.plan));
    await checked();
    await recheck();
    await rm(guardFile);
    await syncDirectory(maintenance);
    const result: {
      replaced: boolean;
      releaseWarning?: ReturnReleaseWarning;
      broadcasts: string[];
      paidWithoutBroadcast: string[];
      payouts: string[];
      telegram: { messages: number; updates: number; recordings: number }[];
      botDisconnected: boolean;
    } = { replaced, ...(releaseWarning ? { releaseWarning } : {}), ...community, telegram, botDisconnected };
    return result;
  } finally { db.close(); }
}
