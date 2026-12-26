import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { hash, privateDirectory, syncDirectory } from "./backend-state.ts";
import { DATABASES, RENEWED, type CopyRoot } from "./community-copy-files.ts";
import { dbGoneThrough } from "./community-media-bootstrap.ts";
import { isBucketName, RETURNED_TOKENS, type ReturnedTokens } from "./community-media-storage.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";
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

/** How many confirmed files across kinds and ages a returned site asks the
 * first token for before deciding the token belongs to another bucket. */
const RETURN_ROOT_SAMPLE_LIMIT = 12;

/** Files that the lost site had stored, for the first token of this server to
 * find. Samples setup's files plus the oldest and newest confirmed media
 * across kinds, excluding completed or attempted removals and abandoned buckets.
 * Check the name even for generations that supplied no eligible samples. */
function returnedTokens(state: string, names: string[]): ReturnedTokens | undefined {
  const pinJournalPath = "wizard/community-pin-journal/pin-journal.sqlite";
  const setupPinsPath = "wizard/web2-configuration-pins/configuration-pins.sqlite";
  const cid = (uri: unknown) =>
    typeof uri === "string" && uri.startsWith("ipfs://") ? uri.slice("ipfs://".length) : "";
  const hasTable = (db: DatabaseSync, name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

  const gone = dbGoneThrough(join(state, "wizard"));
  let highest = 0, incomplete = false, unnamed = false;
  const buckets = new Set<string>();
  // The first saved credential stands in for every surviving generation.
  // A name from one journal cannot fill a gap in the other.
  function generations(db: DatabaseSync, table: "pin_credentials" | "setup_pins") {
    const setup = table === "setup_pins";
    const hasGeneration = hasTable(db, table) &&
      db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === "generation");
    if (!setup && hasTable(db, "funded_pins")) {
      const unbound = hasGeneration ? "AND NOT EXISTS (SELECT 1 FROM pin_credentials c WHERE c.operation_id=f.operation_id)" : "";
      const completed = hasTable(db, "video_pin_removals")
        ? "AND NOT EXISTS (SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id AND r.completed=1)" : "";
      if (db.prepare(`SELECT 1 FROM funded_pins f WHERE state<>'prepared' ${unbound} ${completed} LIMIT 1`).get())
        incomplete = true;
    }
    if (!hasGeneration) {
      if (setup && db.prepare("SELECT 1 FROM setup_pins WHERE state<>'prepared' LIMIT 1").get()) incomplete = true;
      return;
    }
    const evidence = hasTable(db, "pin_bucket_names")
      ? db.prepare("SELECT bucket FROM pin_bucket_names WHERE generation=?") : undefined;
    // Keep the numbering of every binding. A withdrawn refusal can
    // contribute no bucket constraint, but another operation at that same
    // number still can. Older journals without receipts keep every binding.
    const columns = new Set(db.prepare("PRAGMA table_info(funded_pins)").all().map(col => col.name));
    const receipts = !setup && columns.has("provider_receipt_json") && columns.has("result_json") &&
      hasTable(db, "video_pin_removals");
    const filter = setup ? " WHERE state<>'prepared' OR generation IS NOT NULL" : "";
    const rows = db.prepare(receipts
      ? `SELECT DISTINCT c.generation,
          CASE WHEN r.completed=1 AND f.state IN ('running','uncertain') AND f.result_json IS NULL
            THEN f.provider_receipt_json END AS refusal
         FROM pin_credentials c
         LEFT JOIN funded_pins f ON f.operation_id=c.operation_id
         LEFT JOIN video_pin_removals r ON r.operation_id=c.operation_id`
      : `SELECT DISTINCT generation, NULL AS refusal FROM ${table}${filter}`);
    for (const { generation, refusal } of rows.iterate()) {
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
        incomplete = true;
        continue;
      }
      highest = Math.max(highest, generation);
      if (generation <= gone || (typeof refusal === "string" && pinRefusalStatus(refusal) !== null)) continue;
      const recorded = evidence?.all(generation) ?? [];
      const name = recorded[0]?.bucket;
      // A missing observation is compatible with older software. A stored
      // null may be a conflict and cannot be repaired by a returning token.
      if (!recorded.length) unnamed = true;
      else if (recorded.length === 1 && isBucketName(name)) buckets.add(name);
      else incomplete = true;
    }
  }
  const setupNewest: string[] = [];
  const setupOldest: string[] = [];
  const audioOldest: string[] = [];
  const audioNewest: string[] = [];
  const manifestOldest: string[] = [];
  const manifestNewest: string[] = [];
  const videoOldest: string[] = [];
  const videoNewest: string[] = [];
  const mediaOldest: string[] = [];
  const mediaNewest: string[] = [];

  if (names.includes(pinJournalPath)) {
    const db = new DatabaseSync(join(state, pinJournalPath), { readOnly: true });
    try {
      generations(db, "pin_credentials");
      if (hasTable(db, "funded_pins")) {
        const kept = hasTable(db, "video_pin_removals")
          ? hasTable(db, "video_pin_removal_attempts")
            ? " AND operation_id NOT IN (SELECT operation_id FROM video_pin_removals WHERE completed=1 UNION SELECT operation_id FROM video_pin_removal_attempts)"
            : " AND operation_id NOT IN (SELECT operation_id FROM video_pin_removals WHERE completed=1)"
          : "";
        const filterGone = gone > 0 && hasTable(db, "pin_credentials");
        const liveBucket = filterGone
          ? " AND operation_id NOT IN (SELECT operation_id FROM pin_credentials WHERE generation <= ?)"
          : "";
        const baseParams = filterGone ? [gone] : [];
        const pick = (extra: string, order: "ASC" | "DESC", limit: number, extraParams: (string | number)[] = []) =>
          (db
            .prepare(
              `SELECT json_extract(intent_json,'$.uri') AS uri FROM funded_pins WHERE state='confirmed'${kept}${liveBucket}${extra} ORDER BY created_at ${order}, rowid ${order} LIMIT ?`,
            )
            .all(...baseParams, ...extraParams, limit) as Array<{ uri: unknown }>)
            .map((row) => cid(row.uri))
            .filter(Boolean);

        audioOldest.push(...pick(" AND json_extract(intent_json,'$.mediaType')=?", "ASC", 3, ["audio/mpeg"]));
        audioNewest.push(...pick(" AND json_extract(intent_json,'$.mediaType')=?", "DESC", 3, ["audio/mpeg"]));
        manifestOldest.push(...pick(" AND json_extract(intent_json,'$.mediaType')=?", "ASC", 3, ["application/json"]));
        manifestNewest.push(...pick(" AND json_extract(intent_json,'$.mediaType')=?", "DESC", 3, ["application/json"]));
        videoOldest.push(...pick(" AND json_extract(intent_json,'$.mediaType')=?", "ASC", 3, ["video/mp4"]));
        videoNewest.push(...pick(" AND json_extract(intent_json,'$.mediaType')=?", "DESC", 3, ["video/mp4"]));
        mediaOldest.push(...pick("", "ASC", 6));
        mediaNewest.push(...pick("", "DESC", 6));
      }
    } finally {
      db.close();
    }
  }

  if (names.includes(setupPinsPath)) {
    const db = new DatabaseSync(join(state, setupPinsPath), { readOnly: true });
    try {
      if (hasTable(db, "setup_pins")) {
        generations(db, "setup_pins");
        const cols = new Set(
          (db.prepare("PRAGMA table_info(setup_pins)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        const filterGone = gone > 0 && cols.has("generation");
        const liveSetup = filterGone ? " AND (generation IS NULL OR generation > ?)" : "";
        const baseParams = filterGone ? [gone] : [];
        const pick = (order: "ASC" | "DESC", limit: number) =>
          (db
            .prepare(
              `SELECT uri FROM setup_pins WHERE state='confirmed'${liveSetup} ORDER BY created_at ${order}, rowid ${order} LIMIT ?`,
            )
            .all(...baseParams, limit) as Array<{ uri: unknown }>)
            .map((row) => cid(row.uri))
            .filter(Boolean);
        setupNewest.push(...pick("DESC", 3));
        setupOldest.push(...pick("ASC", 3));
      }
    } finally {
      db.close();
    }
  }

  // Interleave kinds and ages so the first small batch checks setup's files,
  // the oldest media and the newest media together.
  const groups = [
    setupNewest,
    audioOldest,
    mediaOldest,
    mediaNewest,
    setupOldest,
    audioNewest,
    manifestOldest,
    videoOldest,
    manifestNewest,
    videoNewest,
  ];
  const roots = new Set<string>();
  let progressed = true;
  while (progressed && roots.size < RETURN_ROOT_SAMPLE_LIMIT) {
    progressed = false;
    for (const group of groups) {
      while (group.length) {
        const next = group.shift()!;
        if (!roots.has(next)) {
          roots.add(next);
          progressed = true;
          break;
        }
      }
      if (roots.size >= RETURN_ROOT_SAMPLE_LIMIT) break;
    }
  }
  // Keep numbering past an abandoned bucket even when its replacement has
  // no pins yet. In contrast, a live generation without samples stays locked.
  if (!highest && !gone && !incomplete && !roots.size) return undefined;
  const empty = gone > 0 && highest <= gone && !incomplete && !roots.size;
  if (gone) highest = Math.max(highest, gone + 1);
  const [bucket] = buckets;
  return {
    schema: "pirate.community-media-returned-tokens/1",
    last: highest,
    roots: [...roots],
    ...(incomplete || buckets.size > 1 ? { blocked: true } : {
      ...(bucket ? { bucket } : {}),
      ...(unnamed ? { unverified: true } : {}),
    }),
    ...(empty ? { empty: true } : {}),
  };
}

/** These come back changed. */
export const CHANGED: Record<string, (raw: string) => object> = {
  [JOURNAL]: returnedJournal, [SIGNING]: returnedPublishing, [ACTIVATION]: returnedActivation,
};

export type CopiedReleaseNote =
  | { state: "ok"; commit: string }
  | { state: "missing"; commit: null }
  | { state: "damaged"; commit: null };

/** The commit of the release that the lost server ran, distinguishing a missing
 * note from an unreadable or malformed one. Every upgrade writes this file anew. */
export async function copiedReleaseNote(opened: string): Promise<CopiedReleaseNote> {
  let text: string;
  try {
    text = await readFile(join(opened, "state/service/web2-local-installation.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing", commit: null };
    return { state: "damaged", commit: null };
  }
  try {
    const { release } = JSON.parse(text) as { release?: { body?: { sourceHead?: unknown } } };
    const commit = release?.body?.sourceHead;
    return typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit)
      ? { state: "ok", commit }
      : { state: "damaged", commit: null };
  } catch {
    return { state: "damaged", commit: null };
  }
}

/** The commit of the release that the lost server ran. Every upgrade writes this file anew. */
export async function copiedRelease(opened: string) {
  return (await copiedReleaseNote(opened)).commit;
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
  const tokens = returnedTokens(join(opened, "state"), names.state);
  if (tokens) {
    const target = join(input.state, "wizard/community-media-vault", RETURNED_TOKENS);
    await write(target, { text: JSON.stringify(tokens) });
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
