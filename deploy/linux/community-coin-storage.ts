import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import {
  generatePrivateKey,
  privateKeyToAccount,
  type PrivateKeyAccount,
} from "viem/accounts";
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import { communityJpeg } from "../../packages/community-setup/community-images.ts";
import {
  assertCoinNetworkAllowed,
  networks,
  parseCoinNetworkName,
  type CoinNetworkName,
} from "../../packages/community-coin/network.ts";
import {
  privateDirectory,
  privateFile,
  syncDirectory,
} from "./backend-state.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";

export type CoinDeliveryHoldReason = "upgrade" | "restore" | "return";

export type CoinReturnMarkerState =
  | { state: "none" }
  | { state: "returned"; copySha256: string }
  | { state: "unreadable"; error: string };

export const COIN_ROOT_DIR = "community-coin";
export const COIN_NETWORK_FILE = "network.json";
export const COIN_KEY_FILE = "signer.hex";
export const COIN_DB_FILE = "coin.sqlite";
export const COIN_NETWORK_SCHEMA = "pirate.community-coin-network/1" as const;
export const COIN_DB_SCHEMA_VERSION = 1 as const;

/** Matches services/upgrade-hold.ts: phases that belong to the old version and
 * hold nothing. Any other phase or an unreadable journal holds deliveries. */
const OLD_VERSION_UPGRADE_PHASES = new Set([
  "starting_predecessor",
  "prepared",
  "staged",
  "stopping",
  "rolling_back",
]);

const PICTURE_HASH_RE = /^[0-9a-f]{64}$/;
const COMMUNITY_ID_RE = /^0x[0-9a-f]{64}$/i;
const KEY_HEX_RE = /^0x[0-9a-f]{64}$/;

export interface CoinDeliverySummary {
  at: number;
  waitingCount: number;
  failedCount: number;
}

export interface CoinMeta {
  schemaVersion: number;
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  signerAddress: Address;
  stepSkipped: boolean;
  deliveryPaused: boolean;
  lastDeliveryAt: number | null;
  lastDeliveryResult: CoinDeliverySummary | null;
}

export interface CoinSkippedInput {
  name?: string;
  symbol?: string;
  pictureHash?: string;
  dollars?: string;
  perDay?: string;
  streak?: boolean;
}

export interface CoinStorageOpenInput {
  wizardDirectory: string;
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
}

export interface CoinStorageHandle {
  readonly dir: string;
  readonly dbPath: string;
  readonly keyPath: string;
  readonly db: DatabaseSync;
  readonly account: PrivateKeyAccount;
  readonly signerAddress: Address;
  readonly network: CoinNetworkName;
  readonly chainId: number;
  readonly communityId: Hex;
  readMeta(): CoinMeta;
  setStepSkipped(skipped: boolean): void;
  setDeliveryPaused(paused: boolean): void;
  recordDelivery(summary: CoinDeliverySummary): void;
  readSkippedInput(): CoinSkippedInput | null;
  saveSkippedInput(input: CoinSkippedInput): void;
  clearSkippedInput(): void;
  storePicture(value: string): string;
  readPicture(hash: string): Uint8Array | null;
  close(): void;
}

export const coinRootPath = (wizardDirectory: string) =>
  join(resolve(wizardDirectory), COIN_ROOT_DIR);

export const coinNetworkPath = (wizardDirectory: string) =>
  join(coinRootPath(wizardDirectory), COIN_NETWORK_FILE);

export const coinNetworkDir = (
  wizardDirectory: string,
  network: CoinNetworkName,
) => join(coinRootPath(wizardDirectory), network);

export const coinKeyPath = (
  wizardDirectory: string,
  network: CoinNetworkName,
) => join(coinNetworkDir(wizardDirectory, network), COIN_KEY_FILE);

export const coinDbPath = (
  wizardDirectory: string,
  network: CoinNetworkName,
) => join(coinNetworkDir(wizardDirectory, network), COIN_DB_FILE);

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function normalizeCommunityId(communityId: string): Hex {
  insist(COMMUNITY_ID_RE.test(communityId), "community_mismatch", 400);
  return communityId.toLowerCase() as Hex;
}

async function writePrivateAtomic(
  directory: string,
  name: string,
  bytes: string | Uint8Array,
): Promise<void> {
  await privateDirectory(directory);
  const target = join(directory, name);
  const tmp = join(
    directory,
    `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(
    tmp,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
  await rename(tmp, target);
  await syncDirectory(directory);
}

/** Reads `<wizardDirectory>/community-coin/network.json` without creating any
 * directory or file on disk. Defaults to `"test"` when absent. */
export async function readCoinNetworkChoice(
  wizardDirectory: string,
): Promise<CoinNetworkName> {
  const wizardRoot = await realpath(resolve(wizardDirectory));
  const root = join(wizardRoot, COIN_ROOT_DIR);
  const file = join(root, COIN_NETWORK_FILE);
  try {
    await lstat(root);
  } catch (error) {
    if (isEnoent(error)) return "test";
    throw error;
  }
  await privateDirectory(root);
  let handle: Awaited<ReturnType<typeof privateFile>>;
  try {
    handle = await privateFile(file, 4096);
  } catch (error) {
    if (isEnoent(error)) return "test";
    throw new CommunityError("coin_network_invalid", 503);
  }
  let raw: string;
  try {
    raw = (await handle.readFile()).toString("utf8");
  } finally {
    await handle.close();
  }
  try {
    const parsed = object(JSON.parse(raw));
    exact(parsed, ["schema", "network"]);
    insist(parsed.schema === COIN_NETWORK_SCHEMA, "coin_network_invalid", 503);
    return parseCoinNetworkName(parsed.network);
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError("coin_network_invalid", 503);
  }
}

/** Read-only check whether a coin is already live on `network`. Used to refuse
 * switching back from `"main"` to `"test"` while a mainnet coin is live. */
export async function hasLiveCoinOnNetwork(
  wizardDirectory: string,
  network: CoinNetworkName,
): Promise<boolean> {
  const wizardRoot = await realpath(resolve(wizardDirectory));
  const dbPath = join(wizardRoot, COIN_ROOT_DIR, network, COIN_DB_FILE);
  try {
    await lstat(dbPath);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 AS yes FROM sqlite_schema WHERE type = 'table' AND name = 'attempts'",
      )
      .get();
    if (!hasTable) return false;
    const row = db
      .prepare(
        "SELECT 1 AS yes FROM attempts WHERE json_extract(data, '$.state') = 'live' LIMIT 1",
      )
      .get();
    return row !== undefined;
  } finally {
    db.close();
  }
}

export async function writeCoinNetworkChoice(
  wizardDirectory: string,
  network: CoinNetworkName,
): Promise<void> {
  const parsed = parseCoinNetworkName(network);
  assertCoinNetworkAllowed(parsed, networks[parsed]);
  if (parsed === "test" && (await hasLiveCoinOnNetwork(wizardDirectory, "main"))) {
    throw new CommunityError("coin_network_downgrade_refused", 409);
  }
  const wizardRoot = await realpath(resolve(wizardDirectory));
  await privateDirectory(wizardRoot);
  const root = join(wizardRoot, COIN_ROOT_DIR);
  await mkdir(root, { mode: 0o700, recursive: false }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  await privateDirectory(root);
  await writePrivateAtomic(
    root,
    COIN_NETWORK_FILE,
    JSON.stringify({ schema: COIN_NETWORK_SCHEMA, network: parsed }, null, 2) +
      "\n",
  );
}

/** Reads `web2-upgrade-journal.json` in `configurationRoot` using the exact
 * phase allowlist from `services/upgrade-hold.ts`. Fail-closed on unreadable
 * or malformed journals. */
export async function isUpgradeHeldOnDisk(
  configurationRoot: string | undefined,
): Promise<boolean> {
  if (!configurationRoot) return false;
  const journalPath = join(configurationRoot, "web2-upgrade-journal.json");
  let raw: string;
  try {
    raw = await readFile(journalPath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return false;
    return true;
  }
  try {
    const parsed = JSON.parse(raw) as { phase?: unknown };
    return (
      typeof parsed?.phase !== "string" ||
      !OLD_VERSION_UPGRADE_PHASES.has(parsed.phase)
    );
  } catch {
    return true;
  }
}

/** Reads active update, restore, and return-in-progress holds on disk.
 * Intentionally does NOT read `web2-return-hold.json`: after a return finishes,
 * only update/restore/return-guard holds and the operator's pause hold deliveries. */
export async function readDeliveryHoldOnDisk(
  configurationRoot: string | undefined,
  maintenanceRoot: string | undefined,
): Promise<CoinDeliveryHoldReason | null> {
  if (configurationRoot) {
    if (await isUpgradeHeldOnDisk(configurationRoot)) {
      return "upgrade";
    }
    try {
      await readFile(
        join(configurationRoot, "web2-restore-journal.json"),
        "utf8",
      );
      return "restore";
    } catch (error) {
      if (!isEnoent(error)) return "restore";
    }
  }
  if (maintenanceRoot) {
    try {
      const raw = await readFile(
        join(maintenanceRoot, "maintenance-guard.json"),
        "utf8",
      );
      try {
        const parsed = JSON.parse(raw) as { schema?: unknown };
        return parsed?.schema === RETURN_GUARD ? "return" : "upgrade";
      } catch {
        return "upgrade";
      }
    } catch (error) {
      if (!isEnoent(error)) return "upgrade";
    }
  }
  return null;
}

const COPY_SHA256_RE = /^[0-9a-f]{64}$/;

/** Reads `<plans>/web2-return.json` and `<stateRoot>/returned/placed.json`
 * without modifying anything on disk. Returns `{ state: "none" }` when neither
 * exists, `{ state: "returned", copySha256 }` only when every present marker
 * carries a valid full 64-hex lowercase `copySha256` (plus schema on
 * `web2-return.json`) and both match when both exist, and `{ state: "unreadable" }`
 * on any read error, invalid JSON, missing identity, or mismatch. */
export async function readReturnMarkerOnDisk(
  plansRoot: string | undefined,
  stateRoot: string | undefined,
): Promise<CoinReturnMarkerState> {
  const readJsonObject = async (
    path: string,
  ): Promise<
    | { kind: "absent" }
    | { kind: "ok"; value: Record<string, unknown> }
    | { kind: "bad" }
  > => {
    let raw: Buffer;
    try {
      raw = await readFile(path);
    } catch (error) {
      if (isEnoent(error)) return { kind: "absent" };
      return { kind: "bad" };
    }
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { kind: "bad" };
      }
      return { kind: "ok", value: parsed as Record<string, unknown> };
    } catch {
      return { kind: "bad" };
    }
  };

  let permitCopySha: string | null = null;
  if (plansRoot) {
    const res = await readJsonObject(join(plansRoot, "web2-return.json"));
    if (res.kind === "bad") {
      return { state: "unreadable", error: "coin_return_marker_unreadable" };
    }
    if (res.kind === "ok") {
      const obj = res.value;
      const body =
        obj.body && typeof obj.body === "object" && !Array.isArray(obj.body)
          ? (obj.body as Record<string, unknown>)
          : obj;
      if (
        body.schema !== "pirate.web2-community-return/1" ||
        typeof body.copySha256 !== "string" ||
        !COPY_SHA256_RE.test(body.copySha256)
      ) {
        return { state: "unreadable", error: "coin_return_marker_unreadable" };
      }
      permitCopySha = body.copySha256;
    }
  }

  let placedCopySha: string | null = null;
  if (stateRoot) {
    const res = await readJsonObject(
      join(stateRoot, "returned", "placed.json"),
    );
    if (res.kind === "bad") {
      return { state: "unreadable", error: "coin_return_marker_unreadable" };
    }
    if (res.kind === "ok") {
      const sha = res.value.copySha256;
      if (typeof sha !== "string" || !COPY_SHA256_RE.test(sha)) {
        return { state: "unreadable", error: "coin_return_marker_unreadable" };
      }
      placedCopySha = sha;
    }
  }

  if (permitCopySha === null && placedCopySha === null) {
    return { state: "none" };
  }
  if (
    permitCopySha !== null &&
    placedCopySha !== null &&
    permitCopySha !== placedCopySha
  ) {
    return { state: "unreadable", error: "coin_return_marker_unreadable" };
  }
  return {
    state: "returned",
    copySha256: (permitCopySha ?? placedCopySha)!,
  };
}

/** Detects whether this installation returned from a backup copy by checking
 * `<plans>/web2-return.json` and `<stateRoot>/returned/placed.json` without
 * modifying anything on disk. Returns false if unreadable. */
export async function hasReturnMarkerOnDisk(
  plansRoot: string | undefined,
  stateRoot: string | undefined,
): Promise<boolean> {
  return (await readReturnMarkerOnDisk(plansRoot, stateRoot)).state === "returned";
}

async function readPrivateCoinKey(
  keyPath: string,
): Promise<{ account: PrivateKeyAccount; address: Address }> {
  let handle: Awaited<ReturnType<typeof privateFile>>;
  try {
    handle = await privateFile(keyPath, 66);
  } catch (error) {
    if (isEnoent(error)) throw new CommunityError("coin_key_missing", 503);
    throw new CommunityError("coin_key_invalid", 503);
  }
  let bytes: Buffer;
  try {
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  try {
    const text = bytes.toString("latin1");
    if (bytes.length !== 66 || !KEY_HEX_RE.test(text)) {
      throw new CommunityError("coin_key_invalid", 503);
    }
    const account = privateKeyToAccount(text as Hex);
    return { account, address: account.address.toLowerCase() as Address };
  } finally {
    bytes.fill(0);
  }
}

async function assertPrivateDbFile(dbPath: string): Promise<void> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(dbPath);
  } catch (error) {
    if (isEnoent(error)) throw new CommunityError("coin_db_missing", 503);
    throw new CommunityError("coin_db_corrupt", 503);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.uid !== uid ||
    (info.mode & 0o077) !== 0
  ) {
    throw new CommunityError("coin_db_corrupt", 503);
  }
}

/** Host-service tables inside `coin.sqlite`. Domain tables (`attempts`, `draft`,
 * `asked`, `adding`, `rules`, `days`, `checked`, `sends`) are owned by
 * `packages/community-coin/{coin,ledger}.ts`. */
const EXTENSION_SCHEMA_SQL = `
pragma journal_mode = wal;
pragma synchronous = full;
pragma busy_timeout = 5000;
create table if not exists meta (
  one integer primary key check (one = 1),
  schema_version integer not null,
  network text not null,
  chain_id integer not null,
  community_id text not null,
  signer_address text not null,
  step_skipped integer not null default 0,
  delivery_paused integer not null default 0,
  last_delivery_at integer,
  last_delivery_result text
) strict;
create table if not exists skipped_input (
  one integer primary key check (one = 1),
  data text not null
) strict;
create table if not exists pictures (
  hash text primary key,
  bytes blob not null
) strict;
`;

interface MetaRow {
  schema_version: number;
  network: string;
  chain_id: number;
  community_id: string;
  signer_address: string;
  step_skipped: number;
  delivery_paused: number;
  last_delivery_at: number | null;
  last_delivery_result: string | null;
}

function createHandle(
  dir: string,
  dbPath: string,
  keyPath: string,
  db: DatabaseSync,
  account: PrivateKeyAccount,
  signerAddress: Address,
  network: CoinNetworkName,
  chainId: number,
  communityId: Hex,
): CoinStorageHandle {
  const readMeta = (): CoinMeta => {
    const row = db
      .prepare("select * from meta where one = 1")
      .get() as unknown as MetaRow | undefined;
    if (!row) throw new CommunityError("coin_db_corrupt", 503);
    let lastDeliveryResult: CoinDeliverySummary | null = null;
    if (row.last_delivery_result !== null) {
      try {
        const parsed = JSON.parse(row.last_delivery_result) as CoinDeliverySummary;
        if (
          Number.isSafeInteger(parsed.at) &&
          Number.isSafeInteger(parsed.waitingCount) &&
          Number.isSafeInteger(parsed.failedCount)
        ) {
          lastDeliveryResult = parsed;
        }
      } catch {
        throw new CommunityError("coin_db_corrupt", 503);
      }
    }
    return {
      schemaVersion: row.schema_version,
      network: parseCoinNetworkName(row.network),
      chainId: row.chain_id,
      communityId: normalizeCommunityId(row.community_id),
      signerAddress: row.signer_address.toLowerCase() as Address,
      stepSkipped: row.step_skipped === 1,
      deliveryPaused: row.delivery_paused === 1,
      lastDeliveryAt: row.last_delivery_at,
      lastDeliveryResult,
    };
  };

  return {
    dir,
    dbPath,
    keyPath,
    db,
    account,
    signerAddress,
    network,
    chainId,
    communityId,
    readMeta,
    setStepSkipped(skipped: boolean) {
      db.prepare("update meta set step_skipped = ? where one = 1").run(
        skipped ? 1 : 0,
      );
    },
    setDeliveryPaused(paused: boolean) {
      db.prepare("update meta set delivery_paused = ? where one = 1").run(
        paused ? 1 : 0,
      );
    },
    recordDelivery(summary: CoinDeliverySummary) {
      insist(
        Number.isSafeInteger(summary.at) &&
          summary.at >= 0 &&
          Number.isSafeInteger(summary.waitingCount) &&
          summary.waitingCount >= 0 &&
          Number.isSafeInteger(summary.failedCount) &&
          summary.failedCount >= 0,
        "invalid_json",
        400,
      );
      db.prepare(
        "update meta set last_delivery_at = ?, last_delivery_result = ? where one = 1",
      ).run(summary.at, JSON.stringify(summary));
    },
    readSkippedInput(): CoinSkippedInput | null {
      const row = db
        .prepare("select data from skipped_input where one = 1")
        .get() as unknown as { data: string } | undefined;
      return row ? (JSON.parse(row.data) as CoinSkippedInput) : null;
    },
    saveSkippedInput(input: CoinSkippedInput) {
      db.prepare(
        "insert into skipped_input(one, data) values (1, ?) on conflict (one) do update set data = excluded.data",
      ).run(JSON.stringify(input));
    },
    clearSkippedInput() {
      db.prepare("delete from skipped_input where one = 1").run();
    },
    storePicture(value: string): string {
      if (value === "") return "";
      if (PICTURE_HASH_RE.test(value)) {
        const exists = db
          .prepare("select 1 as yes from pictures where hash = ?")
          .get(value);
        if (!exists) throw new CommunityError("picture_invalid", 400);
        return value;
      }
      let base64 = value;
      if (value.startsWith("data:")) {
        const prefix = "data:image/jpeg;base64,";
        if (!value.startsWith(prefix)) {
          throw new CommunityError("picture_invalid", 400);
        }
        base64 = value.slice(prefix.length);
      }
      let checked: string;
      try {
        checked = communityJpeg(base64, "avatar");
      } catch {
        throw new CommunityError("picture_invalid", 400);
      }
      const bytes = Buffer.from(checked, "base64");
      const digest = createHash("sha256").update(bytes).digest("hex");
      db.prepare(
        "insert or ignore into pictures(hash, bytes) values (?, ?)",
      ).run(digest, bytes);
      return digest;
    },
    readPicture(hash: string): Uint8Array | null {
      if (!PICTURE_HASH_RE.test(hash)) return null;
      const row = db
        .prepare("select bytes from pictures where hash = ?")
        .get(hash) as unknown as { bytes: Uint8Array } | undefined;
      return row ? new Uint8Array(row.bytes) : null;
    },
    close() {
      db.close();
    },
  };
}

/** Opens an already-initialized `<wizardDirectory>/community-coin/<network>/`
 * folder without creating any directory or file. Returns `null` when the coin
 * has never been initialized on this network. Fails closed if either
 * `signer.hex` or `coin.sqlite` is missing, malformed, or mismatched. */
export async function openExistingCoinStorage(
  input: CoinStorageOpenInput,
): Promise<CoinStorageHandle | null> {
  const network = parseCoinNetworkName(input.network);
  assertCoinNetworkAllowed(network, { chainId: input.chainId });
  const communityId = normalizeCommunityId(input.communityId);
  if (
    network === "test" &&
    (await hasLiveCoinOnNetwork(input.wizardDirectory, "main"))
  ) {
    throw new CommunityError("coin_network_downgrade_refused", 409);
  }
  const wizardRoot = await realpath(resolve(input.wizardDirectory));
  await privateDirectory(wizardRoot);
  const root = join(wizardRoot, COIN_ROOT_DIR);
  const dir = join(root, network);
  try {
    await lstat(dir);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw new CommunityError("coin_db_corrupt", 503);
  }
  try {
    await privateDirectory(root);
    await privateDirectory(dir);
  } catch {
    throw new CommunityError("coin_db_corrupt", 503);
  }

  const keyPath = join(dir, COIN_KEY_FILE);
  const dbPath = join(dir, COIN_DB_FILE);

  // Check both files exist before opening either so missing key or missing DB
  // is always reported as loss rather than silently recreated.
  const { account, address: signerAddress } = await readPrivateCoinKey(keyPath);
  await assertPrivateDbFile(dbPath);

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch {
    throw new CommunityError("coin_db_corrupt", 503);
  }
  try {
    const check = db.prepare("pragma quick_check").get() as unknown as
      | { quick_check?: string }
      | undefined;
    if (check?.quick_check !== "ok") {
      throw new CommunityError("coin_db_corrupt", 503);
    }
    db.exec(EXTENSION_SCHEMA_SQL);
    const handle = createHandle(
      dir,
      dbPath,
      keyPath,
      db,
      account,
      signerAddress,
      network,
      input.chainId,
      communityId,
    );
    const meta = handle.readMeta();
    if (meta.signerAddress !== signerAddress) {
      throw new CommunityError("coin_key_mismatch", 503);
    }
    if (
      meta.schemaVersion !== COIN_DB_SCHEMA_VERSION ||
      meta.network !== network ||
      meta.chainId !== input.chainId ||
      meta.communityId !== communityId
    ) {
      throw new CommunityError("coin_db_corrupt", 503);
    }
    return handle;
  } catch (error) {
    db.close();
    if (error instanceof CommunityError) throw error;
    throw new CommunityError("coin_db_corrupt", 503);
  }
}

/** Opens existing coin storage or atomically creates both `signer.hex` and
 * `coin.sqlite` in a temp directory before renaming into place. Once the
 * directory exists, a missing key or missing database always fails closed. */
export async function ensureCoinStorage(
  input: CoinStorageOpenInput,
): Promise<CoinStorageHandle> {
  const existing = await openExistingCoinStorage(input);
  if (existing) return existing;

  const network = parseCoinNetworkName(input.network);
  assertCoinNetworkAllowed(network, { chainId: input.chainId });
  const communityId = normalizeCommunityId(input.communityId);
  if (
    network === "test" &&
    (await hasLiveCoinOnNetwork(input.wizardDirectory, "main"))
  ) {
    throw new CommunityError("coin_network_downgrade_refused", 409);
  }

  const wizardRoot = await realpath(resolve(input.wizardDirectory));
  await privateDirectory(wizardRoot);
  const root = join(wizardRoot, COIN_ROOT_DIR);
  await mkdir(root, { mode: 0o700, recursive: false }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  await privateDirectory(root);

  const targetDir = join(root, network);
  const tmpDir = join(
    root,
    `.${network}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  await mkdir(tmpDir, { mode: 0o700, recursive: false });

  try {
    const privateKey = generatePrivateKey().toLowerCase() as Hex;
    const signerAddress = privateKeyToAccount(privateKey).address.toLowerCase() as Address;
    const tmpKeyPath = join(tmpDir, COIN_KEY_FILE);
    const keyHandle = await open(
      tmpKeyPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await keyHandle.writeFile(privateKey, "latin1");
      await keyHandle.sync();
    } finally {
      await keyHandle.close();
    }

    const tmpDbPath = join(tmpDir, COIN_DB_FILE);
    const prevMask = process.umask(0o077);
    let tmpDb: DatabaseSync | undefined;
    try {
      tmpDb = new DatabaseSync(tmpDbPath);
      tmpDb.exec(EXTENSION_SCHEMA_SQL);
      tmpDb
        .prepare(
          `insert into meta(
            one, schema_version, network, chain_id, community_id, signer_address,
            step_skipped, delivery_paused, last_delivery_at, last_delivery_result
          ) values (1, ?, ?, ?, ?, ?, 0, 0, null, null)`,
        )
        .run(
          COIN_DB_SCHEMA_VERSION,
          network,
          input.chainId,
          communityId,
          signerAddress,
        );
      tmpDb.exec("pragma wal_checkpoint(truncate)");
    } finally {
      tmpDb?.close();
      process.umask(prevMask);
    }
    await chmod(tmpDbPath, 0o600);
    await syncDirectory(tmpDir);
    await rename(tmpDir, targetDir);
    await syncDirectory(root);
  } catch (error) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  // Record network choice if not already persisted.
  try {
    await lstat(join(root, COIN_NETWORK_FILE));
  } catch (error) {
    if (isEnoent(error)) {
      await writePrivateAtomic(
        root,
        COIN_NETWORK_FILE,
        JSON.stringify(
          { schema: COIN_NETWORK_SCHEMA, network },
          null,
          2,
        ) + "\n",
      );
    }
  }

  const opened = await openExistingCoinStorage(input);
  if (!opened) throw new CommunityError("coin_db_missing", 503);
  return opened;
}
