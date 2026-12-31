import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { hash, privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import { DATABASES, RENEWED, type CopyRoot } from "./community-copy-files.ts";
import { REPORT } from "./community-copy-format.ts";
import { saveReturnedPins, PIN_JOURNAL } from "./community-copy-video.ts";
import { RETURNED_TOKENS, type ReturnedTokens } from "./community-media-storage.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";
import type { HostIdentities } from "./web2-host-keys.ts";

/** What a copy gives to the new machine. Everything else in it describes the old
 * one: it is kept in `returned/`, and nothing there is ever read as current. */
const BACK: Record<CopyRoot, RegExp[]> = {
  state: [
    /^wizard\/primary-approval(-[1-9][0-9]*)?\.json$/,
    /^wizard\/primary-approval-[1-9][0-9]*\.done$/,
    ...DATABASES,
    /^phone\/address-ed25519\.pkcs8\.der$/,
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

/** Each names the Filebase token of a file by its number. */
const PINS = { [PIN_JOURNAL]: "pin_credentials",
  "wizard/web2-configuration-pins/configuration-pins.sqlite": "setup_pins" };
/** How many confirmed files across kinds and ages a returned site asks the
 * first token for before deciding the token belongs to another bucket. */
const RETURN_ROOT_SAMPLE_LIMIT = 12;

/** Files that the lost site had stored, for the first token of this server to
 * find. Samples setup's files plus the oldest and newest confirmed media
 * across kinds (excluding completed/attempted removals and given-up buckets),
 * so removing the newest videos since the copy never causes a false refusal. */
function storedRoots(state: string, names: string[], damaged: Set<string>) {
  const setupPinsPath = "wizard/web2-configuration-pins/configuration-pins.sqlite";
  const cid = (uri: unknown) =>
    typeof uri === "string" && uri.startsWith("ipfs://") ? uri.slice("ipfs://".length) : "";
  const hasTable = (db: DatabaseSync, name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

  let gone = 0, bucket: string | undefined;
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

  if (names.includes(PIN_JOURNAL)) {
    const db = new DatabaseSync(join(state, PIN_JOURNAL), { readOnly: true });
    try {
      // An unreadable purchase proves neither the bucket nor a sample root.
      db.function("readable_purchase", id => Number(!damaged.has(String(id))));
      if (hasTable(db, "pin_buckets_gone")) {
        gone = Number(
          db.prepare("SELECT COALESCE(max(through), 0) AS gone FROM pin_buckets_gone").get()!.gone ?? 0,
        );
      }
      if (hasTable(db, "pin_storage_buckets") && hasTable(db, "pin_credentials")) {
        const row = db.prepare(`SELECT b.bucket FROM pin_storage_buckets b
          JOIN pin_credentials c USING(operation_id)
          WHERE c.generation>? AND b.bucket IS NOT NULL AND readable_purchase(b.operation_id) ORDER BY c.generation DESC LIMIT 1`).get(gone);
        if (row) bucket = String(row.bucket);
      }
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
        const held = " AND NOT EXISTS (SELECT 1 FROM pin_returned_files d WHERE d.operation_id=funded_pins.operation_id AND lost=1)";
        const baseParams = filterGone ? [gone] : [];
        const intent = "CASE WHEN json_valid(intent_json) THEN intent_json END";
        const pick = (type: string, order: "ASC" | "DESC", limit: number) =>
          (db
            .prepare(
              `SELECT json_extract(${intent},'$.uri') AS uri FROM funded_pins
               WHERE state='confirmed' AND readable_purchase(operation_id)${kept}${liveBucket}${held}
               ${type ? `AND json_extract(${intent},'$.mediaType')=?` : ""}
               ORDER BY created_at ${order}, rowid ${order} LIMIT ?`,
            )
            .all(...baseParams, ...(type ? [type] : []), limit) as Array<{ uri: unknown }>)
            .map((row) => cid(row.uri))
            .filter(Boolean);

        audioOldest.push(...pick("audio/mpeg", "ASC", 3));
        audioNewest.push(...pick("audio/mpeg", "DESC", 3));
        manifestOldest.push(...pick("application/json", "ASC", 3));
        manifestNewest.push(...pick("application/json", "DESC", 3));
        videoOldest.push(...pick("video/mp4", "ASC", 3));
        videoNewest.push(...pick("video/mp4", "DESC", 3));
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
  return { roots: [...roots], bucket };
}
/** The highest token number in the copy. The tokens are not in it, and a new
 * server counts from 1 again, so an old number would name nothing or another token. */
function lastToken(state: string, names: string[]) {
  let last = 0;
  for (const [path, table] of Object.entries(PINS)) if (names.includes(path)) {
    const db = new DatabaseSync(join(state, path), { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
        last = Math.max(last, Number(db.prepare(`SELECT max(generation) AS last FROM ${table}`).get()!.last ?? 0));
      // The token after a bucket that was given up may not have stored a file yet.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pin_buckets_gone'").get())
        last = Math.max(last, Number(db.prepare("SELECT max(through)+1 AS last FROM pin_buckets_gone").get()!.last ?? 0));
    } finally { db.close(); }
  }
  return last;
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

async function files(root: string, folder = root, top?: ReadonlySet<string>): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (top && !top.has(entry.name)) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...await files(root, path));
    else {
      assert(entry.isFile(), "community_return_file_invalid");
      found.push(relative(root, path));
    }
  }
  return found.sort();
}
// Use bounded reads even for a database or media object. Reject linked files
// before opening them: verification has no unfinished writes to recover.
async function fileHash(path: string) {
  assert((await lstat(path)).nlink === 1, "community_return_file_invalid");
  const file = await privateFile(path, Infinity);
  try {
    const before = await file.stat({ bigint: true }), digest = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      assert(Buffer.isBuffer(chunk), "community_return_file_invalid");
      digest.update(chunk);
      chunk.fill(0);
    }
    const after = await file.stat({ bigint: true });
    assert(before.ctimeNs === after.ctimeNs && before.size === after.size, "community_return_file_invalid");
    return digest.digest("hex");
  } finally { await file.close(); }
}

// Compare the opened copy in its expected layout with the actual files, even
// when resuming from a receipt. Only the pin inventory is rebuilt in place.
// Catalog delivery always has an approved packet, so its request comes back.
export async function returnMaterial(roots: Record<CopyRoot, string>, opened: boolean) {
  const rows: string[] = [];
  for (const root of ["state", "keys", "setup"] as const) {
    const dir = roots[root];
    const paths = opened ? await files(dir) : root === "setup" ? [IDENTITIES] : await files(dir, dir,
      root === "state" ? new Set(["data", "inputs", "phone", "service", "wizard", "returned"]) : undefined);
    for (const path of paths) {
      if (root === "state" && path === PIN_JOURNAL) continue;
      const active = comesBack(root, path);
      if (!opened && !active && !(root === "state" && /^returned\/(state|keys|setup)\//.test(path))) continue;
      const target = opened && !active ? `state/returned/${root}/${path}` : `${root}/${path}`;
      const file = join(dir, path);
      let digest: string;
      if (root === "setup" && path === IDENTITIES) {
        // The credential is new. Its actual hash is verified against the
        // placed identities and the receipt separately.
        const saved = JSON.parse(await readFile(file, "utf8")) as HostIdentities;
        digest = hash(JSON.stringify({ ...saved, swarmTokenSha256: null }));
      } else if (opened && root === "state" && Object.hasOwn(CHANGED, path)) {
        digest = hash(JSON.stringify(CHANGED[path]!(await readFile(file, "utf8"))));
      } else digest = await fileHash(file);
      rows.push(JSON.stringify([target, digest]));
    }
  }
  return hash(rows.sort().join("\n"));
}

export async function returnedPinsHash(state: string) {
  const tokens = await fileHash(join(state, "wizard/community-media-vault", RETURNED_TOKENS))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  return hash(JSON.stringify([await fileHash(join(state, PIN_JOURNAL)), tokens]));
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

/** When the copy was made. It is only shown, so an older copy without it comes back too. */
async function copyTime(opened: string) {
  try {
    const { createdAt } = JSON.parse(await readFile(join(opened, REPORT), "utf8")) as { createdAt?: unknown };
    return typeof createdAt === "string" && new Date(createdAt).toISOString() === createdAt ? createdAt : undefined;
  } catch { return undefined; }
}

/** Puts an opened copy into the folders that a fresh setup just made. The guard
 * is first, so nothing starts on a half placed community, and the identities are
 * last, because setup takes their presence for a complete set. A cut run goes on
 * with the same copy. After a finished one it changes nothing. Setup then deletes
 * the opened copy, so what is placed must be on the disk before `placed.json` is. */
export async function placeCommunityReturn(input: {
  /** The opened copy: `state`, `keys` and `setup`. */
  opened: string; copySha256: string; state: string; keys: string; setup: string;
  /** With private Live, the right that was reserved at the new writer. */
  writer?: { serviceHash: string };
  materialSha256?: string;
}) {
  const { opened, copySha256 } = input, maintenance = join(input.state, "maintenance");
  assert(/^[a-f0-9]{64}$/.test(copySha256), "community_return_copy_invalid");
  // The setup folder itself belongs to root, and everyone may read its list.
  for (const folder of [opened, input.state, input.keys, dirname(join(input.setup, IDENTITIES)), maintenance]) await privateDirectory(folder);
  const guard = join(maintenance, "maintenance-guard.json"), placed = join(input.state, "returned/placed.json");
  const mark = JSON.stringify({ schema: RETURN_GUARD, copySha256 }) + "\n";
  const finished = await readOr(placed);
  if (finished !== undefined) {
    const result = JSON.parse(finished) as { copySha256: string; copiedAt?: string; placed: number; kept: string[]; storageWarning?: string };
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
  const { file, damaged, ...warning } = await saveReturnedPins(input.state, names.state);
  const inventory = await open(file, "r");
  try { await inventory.sync(); } finally { await inventory.close(); }
  written.state.push(file);
  // With only one token ever, the first one of this server has its number already.
  const highest = lastToken(join(opened, "state"), names.state), last = highest > 1 ? highest : 0;
  // Keep the generation high-water mark, but never sample a disputed
  // purchase as evidence that the first new token names the same bucket.
  const { roots, bucket } = storedRoots(input.state, names.state, damaged);
  if (highest || roots.length || bucket) {
    const target = join(input.state, "wizard/community-media-vault", RETURNED_TOKENS);
    await write(target, { text: JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last, roots, bucket } satisfies ReturnedTokens) });
    written.state.push(target);
  }
  // The old token is revoked and is not in the copy. The storage node gets a new one.
  // A private writer has its own right instead, and then no token may lie here.
  let swarmTokenSha256 = input.writer?.serviceHash;
  if (swarmTokenSha256 === undefined) {
    const token = await readOr(join(input.state, TOKEN)) ?? randomBytes(32).toString("hex");
    await write(join(input.state, TOKEN), { text: token });
    written.state.push(join(input.state, TOKEN));
    swarmTokenSha256 = createHash("sha256").update(token).digest("hex");
  }
  for (const root of ["state", "keys", "setup"] as const) await syncNames(input[root], written[root]);
  await write(join(input.setup, IDENTITIES), { text: JSON.stringify({ ...identities, swarmTokenSha256 }) + "\n" });
  await syncNames(input.setup, [join(input.setup, IDENTITIES)]);
  const copiedAt = await copyTime(opened);
  const result = { copySha256,
    ...(input.materialSha256 && { materialSha256: input.materialSha256, pinsSha256: await returnedPinsHash(input.state) }),
    ...(copiedAt && { copiedAt }), ...warning, placed: count + 1, kept, identitiesSha256: hash(await readFile(join(input.setup, IDENTITIES))) };
  await write(placed, { text: JSON.stringify(result) });
  await syncNames(input.state, [placed]);
  return result;
}
