// Paired Wizard server adapter for the host-side community coin owner port.
// Validates browser payloads strictly, never accepts a browser-supplied owner
// address, classifies coin errors without leaking paths or keys, and degrades
// cleanly when the coin service is unavailable so setup never stalls.
import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decodeFunctionData, keccak256, toHex, type Address, type Hex } from "viem";
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { starterAbi } from "../../../packages/community-coin/abi.ts";
import type { Setup } from "../../../packages/community-coin/coin.ts";
import type { CoinNetworkName } from "../../../packages/community-coin/network.ts";
import {
  CoinCodedError,
  classifyCoinError,
  type CommunityCoinOwnerPort,
  type Web2CoinView,
} from "../../../deploy/linux/community-coin-port.ts";
import {
  coinDbPath,
  type CoinSkippedInput,
} from "../../../deploy/linux/community-coin-storage.ts";

/** Hard bound on non-blocking coin state and picture reads so a silent coin
 * service never stalls setup, Settings, or shutdown. */
export const COIN_READ_TIMEOUT_MS = 3_000;
/** Hard bound on any action sent toward the coin service. */
export const COIN_ACTION_TIMEOUT_MS = 30_000;

/** Owner port supplied by the host coin service (#724). */
export type Web2CoinOwnerPort = CommunityCoinOwnerPort;

export interface ExpectedCoinIdentity {
  owner: Address;
  communityId: Hex;
}

export type Web2CoinAction =
  | "coin-refresh"
  | "coin-estimate"
  | "coin-keep"
  | "coin-skip"
  | "coin-funds"
  | "coin-forget"
  | "coin-prepare-launch"
  | "coin-confirm-launch"
  | "coin-set-rules";

export type Web2CoinRefreshResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["refresh"]>
>;
export type Web2CoinEstimateResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["estimate"]>
>;
export type Web2CoinKeepResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["keep"]>
>;
export type Web2CoinSkipResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["skip"]>
>;
export type Web2CoinFundsResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["funds"]>
>;
export type Web2CoinPrepareLaunchResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["prepareLaunch"]>
> & {
  name?: string;
  symbol?: string;
  picture?: string;
  chainTime?: number;
  deadline?: number;
};
export type Web2CoinConfirmLaunchResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["confirmLaunch"]>
> & {
  chainTime?: number;
};
export type Web2CoinSetRulesResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["setRules"]>
>;

export type Web2CoinOutcome =
  | { action: "coin-refresh"; state: "refreshed"; refresh: Web2CoinRefreshResult }
  | { action: "coin-estimate"; state: "estimated"; estimate: Web2CoinEstimateResult }
  | { action: "coin-keep"; state: "kept"; keep: Web2CoinKeepResult }
  | { action: "coin-skip"; state: "skipped"; skip: Web2CoinSkipResult }
  | { action: "coin-funds"; state: "funds"; funds: Web2CoinFundsResult }
  | { action: "coin-forget"; state: "forgotten"; forget: { ok: true } }
  | { action: "coin-prepare-launch"; state: "prepared"; prepared: Web2CoinPrepareLaunchResult }
  | { action: "coin-confirm-launch"; state: "confirmed"; confirmed: Web2CoinConfirmLaunchResult }
  | { action: "coin-set-rules"; state: "rules-saved"; rules: Web2CoinSetRulesResult };

const PICTURE_HASH_RE = /^[0-9a-f]{64}$/;
const MAX_PICTURE_INPUT_CHARS = 40_000;
const MAX_TEXT_FIELD = 128;

function finiteNumber(value: unknown, code: string): number {
  insist(typeof value === "number" && Number.isFinite(value), code, 400);
  return value;
}

function safeInt(value: unknown, code: string): number {
  insist(typeof value === "number" && Number.isSafeInteger(value), code, 400);
  return value;
}

function boolField(value: unknown): boolean {
  insist(typeof value === "boolean", "invalid_json", 400);
  return value;
}

function boundedString(value: unknown, max: number, code: string): string {
  insist(typeof value === "string" && value.length <= max, code, 400);
  return value;
}

function parseSetupPayload(raw: unknown): Setup {
  const s = object(raw);
  exact(s, ["name", "symbol", "picture", "dollars", "perDay", "streak"]);
  return {
    name: boundedString(s.name, MAX_TEXT_FIELD, "name_invalid"),
    symbol: boundedString(s.symbol, 32, "symbol_invalid"),
    picture: boundedString(
      s.picture,
      MAX_PICTURE_INPUT_CHARS,
      "picture_invalid",
    ),
    dollars: finiteNumber(s.dollars, "amount_invalid"),
    perDay: safeInt(s.perDay, "per_day_invalid"),
    streak: boolField(s.streak),
  };
}

function parseSkippedInput(raw: unknown): CoinSkippedInput {
  const s = object(raw);
  const allowed = new Set([
    "name",
    "symbol",
    "pictureHash",
    "dollars",
    "perDay",
    "streak",
  ]);
  for (const key of Object.keys(s)) {
    insist(allowed.has(key), "invalid_json", 400);
  }
  const parsed: CoinSkippedInput = {};
  if (s.name !== undefined) {
    parsed.name = boundedString(s.name, MAX_TEXT_FIELD, "name_invalid");
  }
  if (s.symbol !== undefined) {
    parsed.symbol = boundedString(s.symbol, 32, "symbol_invalid");
  }
  if (s.pictureHash !== undefined) {
    parsed.pictureHash = boundedString(
      s.pictureHash,
      MAX_PICTURE_INPUT_CHARS,
      "picture_invalid",
    );
  }
  if (s.dollars !== undefined) {
    parsed.dollars = boundedString(s.dollars, 32, "amount_invalid");
  }
  if (s.perDay !== undefined) {
    parsed.perDay = boundedString(s.perDay, 32, "per_day_invalid");
  }
  if (s.streak !== undefined) {
    parsed.streak = boolField(s.streak);
  }
  return parsed;
}

function toCoinCommunityError(error: unknown): CommunityError {
  if (error instanceof CoinCodedError) return error;
  if (error instanceof CommunityError) return error;
  const { status, body } = classifyCoinError(error);
  const code =
    typeof body.error === "string" && body.error.length > 0
      ? body.error
      : "failed";
  const detail: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k !== "error") detail[k] = v;
  }
  return Object.keys(detail).length > 0
    ? new CoinCodedError(code, status, detail)
    : new CommunityError(code, status);
}

function degradedFallback(error: unknown): Web2CoinView {
  const classified = toCoinCommunityError(error);
  return {
    available: false,
    error: classified.code,
    network: "test",
    chainId: 6343,
    status: "not-set-up",
    stepSkipped: false,
    signerAddress: null,
    ownerAddress: null,
    draft: null,
    skippedInput: null,
    coin: null,
    deliveryPaused: false,
    lastDelivery: null,
  };
}

function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([
    work.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    timeout,
  ]);
}

function raceRejectWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([
    work.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    timeout,
  ]);
}

function normalizedPictureHashOf(picture: string): string {
  if (!picture) return "";
  if (PICTURE_HASH_RE.test(picture)) return picture;
  const prefix = "data:image/jpeg;base64,";
  const b64 = picture.startsWith(prefix) ? picture.slice(prefix.length) : picture;
  return createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
}

/** Verifies that a prepared launch returned by the coin service targets the
 * exact signed installation owner and community ID (decoding the actual
 * CoinStarter.start call, plus any top-level owner/communityId fields), and
 * when expectedWish is provided verifies exact name, symbol, and dollars. */
export function verifyPreparedLaunchIdentity(
  prepared: Web2CoinPrepareLaunchResult & {
    owner?: Address;
    communityId?: Hex;
  },
  expected: ExpectedCoinIdentity,
  expectedWish?: Pick<Setup, "name" | "symbol" | "dollars" | "picture">,
): { name: string; symbol: string; picture?: string } {
  const expectedOwner = expected.owner.toLowerCase();
  const expectedCommunity = expected.communityId.toLowerCase();
  // packages/community-coin/coin.ts hashes storage.communityId via
  // keccak256(toHex(id)) when passing `community` to CoinStarter.start.
  const expectedStartCommunity = keccak256(toHex(expectedCommunity)).toLowerCase();
  if (typeof prepared.owner === "string") {
    insist(prepared.owner.toLowerCase() === expectedOwner, "wrong_wallet", 409);
  }
  if (typeof prepared.communityId === "string") {
    insist(
      prepared.communityId.toLowerCase() === expectedCommunity,
      "community_mismatch",
      400,
    );
  }
  const starter = prepared.starter.toLowerCase();
  let verifiedName = "";
  let verifiedSymbol = "";
  let matchedStart = false;
  for (const call of prepared.calls) {
    if (call.to.toLowerCase() !== starter) continue;
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: starterAbi, data: call.data });
    } catch {
      continue;
    }
    if (decoded.functionName !== "start") continue;
    const arg = decoded.args?.[0] as
      | {
          owner?: unknown;
          community?: unknown;
          attempt?: unknown;
          name?: unknown;
          symbol?: unknown;
        }
      | undefined;
    insist(
      arg &&
        typeof arg.owner === "string" &&
        typeof arg.community === "string" &&
        typeof arg.attempt === "string" &&
        typeof arg.name === "string" &&
        typeof arg.symbol === "string",
      "coin_unavailable",
      503,
    );
    insist(arg.owner.toLowerCase() === expectedOwner, "wrong_wallet", 409);
    insist(
      arg.community.toLowerCase() === expectedStartCommunity,
      "community_mismatch",
      400,
    );
    insist(
      arg.attempt.toLowerCase() === prepared.attempt.toLowerCase(),
      "coin_unavailable",
      503,
    );
    verifiedName = arg.name;
    verifiedSymbol = arg.symbol;
    matchedStart = true;
  }
  insist(matchedStart, "coin_unavailable", 503);
  if (expectedWish) {
    insist(verifiedName === expectedWish.name.trim(), "coin_draft_mismatch", 409);
    insist(
      verifiedSymbol === expectedWish.symbol.trim().toUpperCase(),
      "coin_draft_mismatch",
      409,
    );
    insist(prepared.dollars === expectedWish.dollars, "coin_draft_mismatch", 409);
    const expectedPicHash = normalizedPictureHashOf(expectedWish.picture);
    // The picture hash must come from the stored attempt, never echoed from the request.
    insist(typeof prepared.picture === "string", "coin_draft_mismatch", 409);
    insist(prepared.picture === expectedPicHash, "coin_draft_mismatch", 409);
    return {
      name: verifiedName,
      symbol: verifiedSymbol,
      picture: prepared.picture,
    };
  }
  return { name: verifiedName, symbol: verifiedSymbol };
}

const WIZARD_COIN_STATE_FILE = "web2-coin-wizard.json";
const WIZARD_COIN_STATE_SCHEMA = "pirate.web2-coin-wizard/1";

/** Persists plain-Skip dismissal in the Wizard's own state directory so plain
 * Skip survives reloads and restarts without writing any file under
 * `community-coin/`. Never creates a file until the owner skips. */
export async function createWeb2CoinWizardState(directoryInput: string) {
  const directory = resolve(directoryInput);
  const path = join(directory, WIZARD_COIN_STATE_FILE);
  let stepSkipped = false;
  try {
    const meta = await lstat(path);
    if (
      meta.isFile() &&
      !meta.isSymbolicLink() &&
      meta.nlink === 1 &&
      meta.uid === process.getuid!() &&
      !(meta.mode & 0o077) &&
      meta.size < 4096
    ) {
      const parsed = JSON.parse(await readFile(path, "utf8")) as {
        schema?: unknown;
        stepSkipped?: unknown;
      };
      if (
        parsed.schema === WIZARD_COIN_STATE_SCHEMA &&
        parsed.stepSkipped === true
      ) {
        stepSkipped = true;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      stepSkipped = false;
    }
  }

  return {
    isStepSkipped: () => stepSkipped,
    async setStepSkipped(next: boolean): Promise<void> {
      if (next === stepSkipped) return;
      if (!next) {
        stepSkipped = false;
        try {
          await unlink(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return;
      }
      const tmp = `${path}.${randomUUID()}.tmp`;
      const body =
        JSON.stringify({
          schema: WIZARD_COIN_STATE_SCHEMA,
          stepSkipped: true,
        }) + "\n";
      const handle = await open(tmp, "wx", 0o600);
      try {
        await handle.writeFile(body, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, path);
      stepSkipped = true;
    },
  };
}

/** Reads the persisted picture hash from the stored `attempts` row in
 * `coin.sqlite` (read-only) so launch verification never echoes the browser's
 * request when `CommunityCoinOwnerPort.prepareLaunch` omits `picture`. */
export function readStoredCoinAttemptPicture(
  wizardDirectory: string,
): (attempt: Hex, network: CoinNetworkName) => Promise<string | null> {
  const root = resolve(wizardDirectory);
  return async (attempt, network) => {
    const dbPath = coinDbPath(root, network);
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const stmt = db.prepare("select data from attempts where attempt = ?");
      const row = (stmt.get(attempt) ??
        (attempt.toLowerCase() !== attempt
          ? stmt.get(attempt.toLowerCase())
          : undefined)) as { data?: unknown } | undefined;
      if (typeof row?.data !== "string") return null;
      const parsed = JSON.parse(row.data) as { picture?: unknown };
      return typeof parsed.picture === "string" ? parsed.picture : null;
    } catch {
      return null;
    } finally {
      db?.close();
    }
  };
}

function validChainTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

export function createWeb2CoinSetup(
  port?: Web2CoinOwnerPort,
  options?: {
    readTimeoutMs?: number;
    actionTimeoutMs?: number;
    readAttemptPicture?: (
      attempt: Hex,
      network: CoinNetworkName,
    ) => Promise<string | null>;
    readChainTime?: () => Promise<number | null>;
  },
) {
  const defaultReadTimeoutMs = options?.readTimeoutMs ?? COIN_READ_TIMEOUT_MS;
  const defaultActionTimeoutMs =
    options?.actionTimeoutMs ?? COIN_ACTION_TIMEOUT_MS;
  async function readChainTimeSafe(): Promise<number | null> {
    if (!options?.readChainTime) return null;
    const work = Promise.resolve()
      .then(() => options.readChainTime!())
      .then((ts) => validChainTime(ts))
      .catch(() => null);
    return raceWithTimeout(work, defaultReadTimeoutMs, () => null);
  }
  return {
    configured: Boolean(port),

    /** Local-only read bounded to 3 s that never throws and never holds up setup. */
    async readSafe(
      timeoutMs = defaultReadTimeoutMs,
    ): Promise<Web2CoinView | null> {
      if (!port) return null;
      const work = Promise.resolve()
        .then(() => port.read())
        .catch((error) => degradedFallback(error));
      return raceWithTimeout(work, timeoutMs, () =>
        degradedFallback(new CommunityError("coin_unavailable", 503)),
      );
    },

    async readPicture(
      hash: string,
      timeoutMs = defaultReadTimeoutMs,
    ): Promise<Uint8Array | null> {
      if (!port || !PICTURE_HASH_RE.test(hash)) return null;
      const work = Promise.resolve()
        .then(async () => {
          const bytes = await port.readPicture(hash);
          return bytes && bytes.byteLength > 0 ? bytes : null;
        })
        .catch(() => null);
      return raceWithTimeout(work, timeoutMs, () => null);
    },

    async act(
      action: string,
      rawBody: unknown,
      expected?: ExpectedCoinIdentity,
    ): Promise<Web2CoinOutcome> {
      insist(port, "coin_unavailable", 503);
      const body = object(structuredClone(rawBody));
      delete body.revision;
      const bound = <T>(work: Promise<T>): Promise<T> =>
        raceRejectWithTimeout(
          work,
          defaultActionTimeoutMs,
          () => new CommunityError("coin_unavailable", 503),
        );
      try {
        switch (action) {
          case "coin-refresh": {
            exact(body, []);
            return {
              action: "coin-refresh",
              state: "refreshed",
              refresh: await bound(port.refresh()),
            };
          }
          case "coin-estimate": {
            exact(body, ["dollars", "perDay", "streak"]);
            const estimate = await bound(
              port.estimate({
                dollars: finiteNumber(body.dollars, "amount_invalid"),
                perDay: safeInt(body.perDay, "per_day_invalid"),
                streak: boolField(body.streak),
              }),
            );
            return { action: "coin-estimate", state: "estimated", estimate };
          }
          case "coin-keep": {
            exact(body, ["draft"]);
            const keep = await bound(
              port.keep({
                draft: parseSetupPayload(body.draft),
              }),
            );
            return { action: "coin-keep", state: "kept", keep };
          }
          case "coin-skip": {
            exact(body, body.input !== undefined ? ["input"] : []);
            const skip = await bound(
              port.skip(
                body.input !== undefined
                  ? { input: parseSkippedInput(body.input) }
                  : undefined,
              ),
            );
            return { action: "coin-skip", state: "skipped", skip };
          }
          case "coin-funds": {
            exact(body, ["dollars", "what"]);
            insist(body.what === "launch", "invalid_json", 400);
            const funds = await bound(
              port.funds({
                dollars: finiteNumber(body.dollars, "amount_invalid"),
                what: "launch",
              }),
            );
            return { action: "coin-funds", state: "funds", funds };
          }
          case "coin-forget": {
            exact(body, ["what"]);
            insist(body.what === "launch", "invalid_json", 400);
            const forget = await bound(port.forget({ what: "launch" }));
            return { action: "coin-forget", state: "forgotten", forget };
          }
          case "coin-prepare-launch": {
            exact(body, ["wish"]);
            const parsedWish = parseSetupPayload(body.wish);
            const prepareInput = expected
              ? ({ wish: parsedWish, expected } as { wish: Setup })
              : { wish: parsedWish };
            const rawPrepared = (await bound(
              port.prepareLaunch(prepareInput),
            )) as Web2CoinPrepareLaunchResult;
            const storedPicture =
              typeof rawPrepared.picture === "string"
                ? rawPrepared.picture
                : options?.readAttemptPicture
                  ? await bound(
                      options.readAttemptPicture(
                        rawPrepared.attempt,
                        rawPrepared.network,
                      ),
                    )
                  : null;
            const preparedWithStored: Web2CoinPrepareLaunchResult =
              storedPicture !== null
                ? { ...rawPrepared, picture: storedPicture }
                : rawPrepared;
            const chainTime =
              validChainTime(rawPrepared.chainTime) ??
              (await readChainTimeSafe());
            if (expected) {
              const verified = verifyPreparedLaunchIdentity(
                preparedWithStored,
                expected,
                parsedWish,
              );
              if (verified.picture) {
                const storedPic = await bound(port.readPicture(verified.picture));
                insist(
                  storedPic && storedPic.byteLength > 0,
                  "coin_draft_mismatch",
                  409,
                );
              }
              return {
                action: "coin-prepare-launch",
                state: "prepared",
                prepared: {
                  ...preparedWithStored,
                  name: verified.name,
                  symbol: verified.symbol,
                  ...(verified.picture !== undefined
                    ? { picture: verified.picture }
                    : {}),
                  ...(chainTime !== null ? { chainTime } : {}),
                },
              };
            }
            return {
              action: "coin-prepare-launch",
              state: "prepared",
              prepared: {
                ...preparedWithStored,
                ...(chainTime !== null ? { chainTime } : {}),
              },
            };
          }
          case "coin-confirm-launch": {
            exact(body, []);
            const confirmed = (await bound(
              port.confirmLaunch(),
            )) as Web2CoinConfirmLaunchResult;
            const chainTime = confirmed.live
              ? null
              : validChainTime(confirmed.chainTime) ??
                (await readChainTimeSafe());
            return {
              action: "coin-confirm-launch",
              state: "confirmed",
              confirmed:
                chainTime !== null ? { ...confirmed, chainTime } : confirmed,
            };
          }
          case "coin-set-rules": {
            exact(body, ["perDay", "streak"]);
            const rules = await bound(
              port.setRules({
                perDay: safeInt(body.perDay, "per_day_invalid"),
                streak: boolField(body.streak),
              }),
            );
            return { action: "coin-set-rules", state: "rules-saved", rules };
          }
          default:
            throw new CommunityError("web2_action_unknown", 400);
        }
      } catch (error) {
        throw toCoinCommunityError(error);
      }
    },
  };
}
