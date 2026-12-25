import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { hash, privateDirectory, syncDirectory } from "./backend-state.ts";
import { DATABASES, RENEWED, type CopyRoot } from "./community-copy-files.ts";
import {
  MEDIA_BUCKETS_FILE,
  parseMediaBuckets,
  RETURNED_TOKENS,
  UNKNOWN_BUCKET,
  type ReturnedTokens,
} from "./community-media-storage.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";
import type { HostIdentities } from "./web2-host-keys.ts";

/** What a copy gives to the new machine. Everything else in it describes the old
 * one: it is kept in `returned/`, and nothing there is ever read as current. */
const BACK: Record<CopyRoot, RegExp[]> = {
  state: [
    ...DATABASES,
    /^data\/objects\/([\w.-]+\/)*[\w.-]+$/,
    /^inputs\/((publisher|operator|live-feed|drawing)\.hex|readback\.key|server\.(key|crt)|upstream-ca\.crt)$/,
    // The key agent gives out the publishing credential only with the approval of these inputs beside them.
    /^service\/service-secrets\/managed-inputs\.json(\.attended-(request|proof))?$/,
    /^wizard\/community-media-buckets\.json$/,
    /^wizard\/web2-(wizard-(original|initialized)|signing-(selection|initialized|accepted|sidecar)|activation-sidecar)\.json$/,
    /^wizard\/ens-mirror\/web2-ens-mirror-original\.json$/,
    /^wizard\/telegram-bot\/state\.json$/,
  ],
  keys: [
    /^roles\/((channel|media|speech|publisher)\.bin|service-auth\.txt)$/,
    /^issuer\/(issuer-ed25519\.pkcs8\.der|issuer-public\.json)$/,
    /^drawing\/drawing\.hex$/,
    /^(redirect|redirects\/[\w.-]+)\/leaf\.(pem|key)$/,
    /^names\/names\.json$/,
  ],
  setup: [/^public\/identities\.json$/],
};
const IDENTITIES = "public/identities.json", JOURNAL = "wizard/web2-wizard-original.json",
  SIGNING = "wizard/web2-signing-sidecar.json", ACTIVATION = "wizard/web2-activation-sidecar.json", READY = /^data\/readiness\//;
const TOKEN = "inputs/swarm-auth.txt";
const MANAGED = "service/service-secrets/managed-inputs.json";

export const comesBack = (root: CopyRoot, path: string) =>
  !(root === "state" && READY.test(path)) && BACK[root].some((pattern) => pattern.test(path));

/** The community stays registered. Its installation was on the lost machine, so
 * the owner reviews and signs a new one. */
export function returnedJournal(raw: string): Journal {
  const journal = JSON.parse(raw) as Journal;
  assert(journal.schema === "pirate.web2-wizard-original/1" && Number.isSafeInteger(journal.revision) &&
    journal.enrollment?.operations.some((row) => row.kind === "registration" && row.state === "consumed"),
  "community_return_not_registered");
  return { ...journal, revision: journal.revision + 1, phase: "registered", pending: null, installDraft: null,
    installPlan: null, installationCommitment: null, observation: null, installationReselection: null };
}

/** The owner's permission to publish stays. The host had put it in force for the
 * lost machine's plan, with the managed service's profile. The Wizard does that
 * again once the site runs. */
export function returnedPublishing(raw: string) {
  const saved = JSON.parse(raw) as { schema: string; attachment: object | null };
  assert(saved.schema === "pirate.web2-signing-sidecar/1", "community_return_publishing_invalid");
  return saved.attachment === null ? saved : { ...saved, attachmentPending: true };
}

/** What the owner approved for Study, Karaoke and Dance. The host signed it for
 * the lost machine's plan, so the Wizard confirms it on the chain again. */
export function returnedActivation(raw: string) {
  const saved = JSON.parse(raw) as { schema: string; transactionHash: string | null };
  assert(saved.schema === "pirate.web2-activation-sidecar/1", "community_return_activation_invalid");
  return { ...saved, live: false, ...(saved.transactionHash === null ? {} : { confirmedOnChain: false, activationPending: true }) };
}

/** Where the lost site was, and the chain node that setup asks about its accounts. */
export interface OldHost { dns: { serverIpv4: string }; rpcTransportUrl: string }
export function returnedHost(raw: string): OldHost {
  const { dns, rpcTransportUrl } = JSON.parse(raw) as OldHost;
  assert(isIPv4(dns.serverIpv4) && /^https?:$/.test(new URL(rpcTransportUrl).protocol), "community_return_old_server_invalid");
  return { dns, rpcTransportUrl };
}

/** Each names the Filebase token of a file by its number. */
const PINS = { "wizard/community-pin-journal/pin-journal.sqlite": "pin_credentials",
  "wizard/web2-configuration-pins/configuration-pins.sqlite": "setup_pins" };
/** Files that the lost site had stored, for the first token of this server to
 * find. When the site has confirmed media that was not removed or left in a
 * given-up bucket, only those media files prove the old bucket; configuration
 * files alone prove it only when no live media exists. */
function storedRoots(state: string, names: string[]) {
  const read = (path: string, table: string, uri: string, excludeGone: boolean) => {
    if (!names.includes(path)) return [];
    const db = new DatabaseSync(join(state, path), { readOnly: true });
    try {
      const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      if (!has(table)) return [];
      const kept = has("video_pin_removals")
        ? has("video_pin_removal_attempts")
          ? " AND operation_id NOT IN (SELECT operation_id FROM video_pin_removals WHERE completed=1 UNION SELECT operation_id FROM video_pin_removal_attempts)"
          : " AND operation_id NOT IN (SELECT operation_id FROM video_pin_removals WHERE completed=1)"
        : "";
      const liveBucket =
        excludeGone && has("pin_credentials") && has("pin_buckets_gone")
          ? " AND operation_id NOT IN (SELECT operation_id FROM pin_credentials WHERE generation <= COALESCE((SELECT max(through) FROM pin_buckets_gone), 0))"
          : "";
      const roots = new Set<string>();
      for (const row of db.prepare(`SELECT ${uri} AS uri FROM ${table} WHERE state='confirmed'${kept}${liveBucket} ORDER BY created_at DESC LIMIT 3`).all())
        roots.add(String(row.uri).slice("ipfs://".length));
      return [...roots];
    } finally { db.close(); }
  };
  const media = read(
    "wizard/community-pin-journal/pin-journal.sqlite",
    "funded_pins",
    "json_extract(intent_json,'$.uri')",
    true,
  );
  if (media.length) return media;
  return read(
    "wizard/web2-configuration-pins/configuration-pins.sqlite",
    "setup_pins",
    "uri",
    false,
  );
}
/** Known bucket names of the lost site's live or open files, newest first.
 * Includes open removals (even attempted ones) so returning with a bucket
 * whose only remaining file has an open removal is never refused. */
function returnBuckets(state: string, names: string[], copiedBuckets: Record<string, string>) {
  const collect = (generations: Array<number | null>) => {
    const buckets: string[] = [];
    let hasUnknown = false;
    for (const gen of generations) {
      const name = gen ? copiedBuckets[String(gen)] : undefined;
      if (name && name !== UNKNOWN_BUCKET) {
        if (!buckets.includes(name)) buckets.push(name);
      } else {
        hasUnknown = true;
      }
    }
    return { buckets, hasUnknown };
  };
  const pinPath = "wizard/community-pin-journal/pin-journal.sqlite";
  if (names.includes(pinPath)) {
    const db = new DatabaseSync(join(state, pinPath), { readOnly: true });
    try {
      const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      if (has("funded_pins")) {
        const cols = new Set((db.prepare("PRAGMA table_info(funded_pins)").all() as Array<{ name: string }>).map((c) => c.name));
        const hasCreds = has("pin_credentials");
        const joinCreds = hasCreds ? "LEFT JOIN pin_credentials c ON c.operation_id=f.operation_id" : "";
        const genExpr = hasCreds ? "c.generation" : "NULL";
        const receiptExpr = cols.has("provider_receipt_json") ? "f.provider_receipt_json" : "NULL";
        const resultExpr = cols.has("result_json") ? "f.result_json" : "NULL";
        const notDone = has("video_pin_removals")
          ? " AND f.operation_id NOT IN (SELECT operation_id FROM video_pin_removals WHERE completed=1)"
          : "";
        const liveBucket =
          hasCreds && has("pin_buckets_gone")
            ? " AND (c.generation IS NULL OR c.generation > COALESCE((SELECT max(through) FROM pin_buckets_gone), 0))"
            : "";
        const rows = (
          db.prepare(
            `SELECT ${genExpr} AS generation, ${receiptExpr} AS receipt, ${resultExpr} AS result
             FROM funded_pins f ${joinCreds}
             WHERE f.state<>'prepared'${notDone}${liveBucket}
             ORDER BY f.created_at DESC`,
          ).all() as Array<{ generation: number | null; receipt: string | null; result: string | null }>
        ).filter((r) => r.result !== null || pinRefusalStatus(r.receipt) === null);
        if (rows.length) return collect(rows.map((r) => (r.generation === null ? null : Number(r.generation))));
      }
    } finally { db.close(); }
  }
  const setupPath = "wizard/web2-configuration-pins/configuration-pins.sqlite";
  if (names.includes(setupPath)) {
    const db = new DatabaseSync(join(state, setupPath), { readOnly: true });
    try {
      const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      if (has("setup_pins")) {
        const rows = db.prepare(
          "SELECT generation FROM setup_pins WHERE state='confirmed' ORDER BY created_at DESC",
        ).all() as Array<{ generation: number | null }>;
        if (rows.length) return collect(rows.map((r) => (r.generation === null ? null : Number(r.generation))));
      }
    } finally { db.close(); }
  }
  return { buckets: [] as string[], hasUnknown: false };
}
/** The highest token number in the copy. The tokens are not in it, and a new
 * server counts from 1 again, so an old number would name nothing or another token. */
function lastToken(state: string, names: string[], copiedBuckets: Record<string, string>) {
  let last = 0;
  for (const key of Object.keys(copiedBuckets)) last = Math.max(last, Number(key));
  for (const [path, table] of Object.entries(PINS)) if (names.includes(path)) {
    const db = new DatabaseSync(join(state, path), { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
        last = Math.max(last, Number(db.prepare(`SELECT max(generation) AS last FROM ${table}`).get()!.last ?? 0));
      // The token after a bucket that was given up may not have stored a file yet.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_buckets_gone'").get())
        last = Math.max(last, Number(db.prepare("SELECT max(through)+1 AS last FROM pin_buckets_gone").get()!.last ?? 0));
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_removal_bucket_attempts'").get())
        last = Math.max(last, Number(db.prepare("SELECT max(generation) AS last FROM pin_removal_bucket_attempts").get()!.last ?? 0));
    } finally { db.close(); }
  }
  return last;
}

/** These come back changed. */
export const CHANGED: Record<string, (raw: string) => object> = {
  [JOURNAL]: returnedJournal, [SIGNING]: returnedPublishing, [ACTIVATION]: returnedActivation,
};

/** The commit of the release that the lost server ran. Every upgrade writes this file anew. */
export async function copiedRelease(opened: string) {
  const text = await readOr(join(opened, "state/service/web2-local-installation.json"));
  if (text === undefined) return null;
  const { release } = JSON.parse(text) as { release?: { body?: { sourceHead?: unknown } } }, commit = release?.body?.sourceHead;
  return typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit) ? commit : null;
}

async function files(root: string, folder = root): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...await files(root, path));
    else {
      assert(entry.isFile(), "community_return_file_invalid");
      found.push(relative(root, path));
    }
  }
  return found.sort();
}
async function write(target: string, from: { file: string } | { text: string }) {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const part = target + ".returning";
  await rm(part, { force: true });
  if ("file" in from) await copyFile(from.file, part);
  const file = await open(part, "file" in from ? "r+" : "wx", 0o600);
  try {
    if ("text" in from) await file.writeFile(from.text);
    await file.chmod(0o600);
    await file.sync();
  } finally { await file.close(); }
  await rename(part, target);
}
/** A power cut can take a file's name, or its folder's, until the folder above is
 * synced. `keys` and `setup` can be on another filesystem than the site's data. */
async function syncNames(root: string, paths: string[]) {
  const folders = new Set<string>();
  for (const path of paths) for (let at = dirname(path); !folders.has(at); at = dirname(at)) {
    folders.add(at);
    if (at === root) break;
  }
  for (const folder of folders) await syncDirectory(folder);
}
const readOr = async (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
});

/** Puts an opened copy into the folders that a fresh setup just made. The guard
 * is first, so nothing starts on a half placed community, and the identities are
 * last, because setup takes their presence for a complete set. A cut run goes on
 * with the same copy. After a finished one it changes nothing. Setup then deletes
 * the opened copy, so what is placed must be on the disk before `placed.json` is. */
export async function placeCommunityReturn(input: {
  /** The opened copy: `state`, `keys` and `setup`. */
  opened: string; copySha256: string; state: string; keys: string; setup: string;
}) {
  const { opened, copySha256 } = input, maintenance = join(input.state, "maintenance");
  assert(/^[a-f0-9]{64}$/.test(copySha256), "community_return_copy_invalid");
  // The setup folder itself belongs to root, and everyone may read its list.
  for (const folder of [opened, input.state, input.keys, dirname(join(input.setup, IDENTITIES)), maintenance]) await privateDirectory(folder);
  const guard = join(maintenance, "maintenance-guard.json"), placed = join(input.state, "returned/placed.json");
  const mark = JSON.stringify({ schema: RETURN_GUARD, copySha256 }) + "\n";
  const finished = await readOr(placed);
  if (finished !== undefined) {
    const result = JSON.parse(finished) as { copySha256: string; placed: number; kept: string[] };
    assert(result.copySha256 === copySha256, "community_return_other_copy");
    await syncNames(input.state, [placed]); // The run that wrote it can have ended right after.
    return result;
  }
  const names = Object.fromEntries(await Promise.all((["state", "keys", "setup"] as const).map(async (root) =>
    [root, await files(join(opened, root))]))) as Record<CopyRoot, string[]>;
  assert(!names.state.some((path) => RENEWED.test(path)), "community_return_after_renewal_unsupported");
  assert(names.setup.includes(IDENTITIES) && names.state.includes(JOURNAL), "community_return_copy_incomplete");
  const identities = JSON.parse(await readFile(join(opened, "setup", IDENTITIES), "utf8")) as HostIdentities;
  const changed = new Map<string, string>();
  for (const [path, change] of Object.entries(CHANGED)) if (names.state.includes(path))
    changed.set(path, JSON.stringify(change(await readFile(join(opened, "state", path), "utf8"))));

  const begun = await readOr(guard);
  if (begun === undefined) {
    // Setup made these folders empty. Anything in them belongs to another site.
    for (const folder of ["data", "plans", "wizard", "service"]) assert(!(await files(join(input.state, folder))).length, "community_return_server_in_use");
    assert(!(await lstat(join(input.setup, IDENTITIES)).catch(() => undefined)), "community_return_server_in_use");
    await write(guard, { text: mark });
    await syncDirectory(maintenance);
  } else assert(begun === mark, "community_return_server_in_use");

  // A packet that nobody had approved yet names the lost machine's plan. Its request alone would refuse every later one.
  const unapproved = (path: string) => path.startsWith(MANAGED + ".attended-") && !names.state.includes(MANAGED);
  const kept: string[] = [], written: Record<CopyRoot, string[]> = { state: [], keys: [], setup: [] };
  let count = 0;
  for (const root of ["state", "keys", "setup"] as const) for (const path of names[root]) {
    if (root === "setup" && path === IDENTITIES) continue; // Last, below.
    const from = join(opened, root, path);
    if (!comesBack(root, path) || root === "state" && unapproved(path)) {
      kept.push(`${root}/${path}`);
      const target = join(input.state, "returned", root, path);
      await write(target, { file: from });
      written.state.push(target);
      continue;
    }
    const target = join(input[root], path);
    const text = root === "state" ? changed.get(path) : undefined;
    await write(target, text === undefined ? { file: from } : { text });
    written[root].push(target);
    count++;
  }
  const copiedBuckets = names.state.includes(`wizard/${MEDIA_BUCKETS_FILE}`)
    ? parseMediaBuckets(JSON.parse(await readFile(join(opened, "state/wizard", MEDIA_BUCKETS_FILE), "utf8")))
    : {};
  // With only one token ever, the first one of this server has its number already.
  const highest = lastToken(join(opened, "state"), names.state, copiedBuckets), last = highest > 1 ? highest : 0;
  const { buckets, hasUnknown } = returnBuckets(join(opened, "state"), names.state, copiedBuckets);
  const roots = !hasUnknown && buckets.length ? [] : storedRoots(join(opened, "state"), names.state);
  if (last || buckets.length || roots.length) {
    const target = join(input.state, "wizard/community-media-vault", RETURNED_TOKENS);
    const payload: ReturnedTokens = {
      schema: "pirate.community-media-returned-tokens/1",
      last,
      ...(buckets.length ? { buckets } : {}),
      ...(roots.length ? { roots } : {}),
    };
    await write(target, { text: JSON.stringify(payload) });
    written.state.push(target);
  }
  // The old token is revoked and is not in the copy. The storage node gets a new one.
  const token = await readOr(join(input.state, TOKEN)) ?? randomBytes(32).toString("hex");
  await write(join(input.state, TOKEN), { text: token });
  written.state.push(join(input.state, TOKEN));
  for (const root of ["state", "keys", "setup"] as const) await syncNames(input[root], written[root]);
  await write(join(input.setup, IDENTITIES), { text: JSON.stringify({ ...identities,
    swarmTokenSha256: createHash("sha256").update(token).digest("hex") }) + "\n" });
  await syncNames(input.setup, [join(input.setup, IDENTITIES)]);
  const result = { copySha256, placed: count + 1, kept, identitiesSha256: hash(await readFile(join(input.setup, IDENTITIES))) };
  await write(placed, { text: JSON.stringify(result) });
  await syncNames(input.state, [placed]);
  return result;
}
