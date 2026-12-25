// Paired Wizard server adapter for the host-side community coin owner port.
// Validates browser payloads strictly, never accepts a browser-supplied owner
// address, classifies coin errors without leaking paths or keys, and degrades
// cleanly when the coin service is unavailable so setup never stalls.
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../../packages/community/common.ts";
import type { Setup } from "../../../packages/community-coin/coin.ts";
import {
  CoinCodedError,
  classifyCoinError,
  type CommunityCoinOwnerPort,
  type Web2CoinView,
} from "../../../deploy/linux/community-coin-port.ts";
import type { CoinSkippedInput } from "../../../deploy/linux/community-coin-storage.ts";

/** Extended owner port accepting the optional readPicture method requested in
 * WANTED-SETUP.md while staying directly compatible with #724's port. */
export type Web2CoinOwnerPort = CommunityCoinOwnerPort & {
  readPicture?(hash: string): Promise<Uint8Array | null>;
};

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
>;
export type Web2CoinConfirmLaunchResult = Awaited<
  ReturnType<CommunityCoinOwnerPort["confirmLaunch"]>
>;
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

export function createWeb2CoinSetup(port?: Web2CoinOwnerPort) {
  return {
    configured: Boolean(port),

    /** Local-only read that never throws and never holds up setup or state. */
    async readSafe(): Promise<Web2CoinView | null> {
      if (!port) return null;
      try {
        return await port.read();
      } catch (error) {
        return degradedFallback(error);
      }
    },

    async readPicture(hash: string): Promise<Uint8Array | null> {
      if (!port?.readPicture || !PICTURE_HASH_RE.test(hash)) return null;
      try {
        const bytes = await port.readPicture(hash);
        return bytes && bytes.byteLength > 0 ? bytes : null;
      } catch {
        return null;
      }
    },

    async act(action: string, rawBody: unknown): Promise<Web2CoinOutcome> {
      insist(port, "coin_unavailable", 503);
      const body = object(structuredClone(rawBody));
      delete body.revision;
      try {
        switch (action) {
          case "coin-refresh": {
            exact(body, []);
            return { action: "coin-refresh", state: "refreshed", refresh: await port.refresh() };
          }
          case "coin-estimate": {
            exact(body, ["dollars", "perDay", "streak"]);
            const estimate = await port.estimate({
              dollars: finiteNumber(body.dollars, "amount_invalid"),
              perDay: safeInt(body.perDay, "per_day_invalid"),
              streak: boolField(body.streak),
            });
            return { action: "coin-estimate", state: "estimated", estimate };
          }
          case "coin-keep": {
            exact(body, ["draft"]);
            const keep = await port.keep({
              draft: parseSetupPayload(body.draft),
            });
            return { action: "coin-keep", state: "kept", keep };
          }
          case "coin-skip": {
            exact(body, body.input !== undefined ? ["input"] : []);
            const skip = await port.skip(
              body.input !== undefined
                ? { input: parseSkippedInput(body.input) }
                : undefined,
            );
            return { action: "coin-skip", state: "skipped", skip };
          }
          case "coin-funds": {
            exact(body, ["dollars", "what"]);
            insist(body.what === "launch", "invalid_json", 400);
            const funds = await port.funds({
              dollars: finiteNumber(body.dollars, "amount_invalid"),
              what: "launch",
            });
            return { action: "coin-funds", state: "funds", funds };
          }
          case "coin-forget": {
            exact(body, ["what"]);
            insist(body.what === "launch", "invalid_json", 400);
            const forget = await port.forget({ what: "launch" });
            return { action: "coin-forget", state: "forgotten", forget };
          }
          case "coin-prepare-launch": {
            exact(body, ["wish"]);
            const prepared = await port.prepareLaunch({
              wish: parseSetupPayload(body.wish),
            });
            return { action: "coin-prepare-launch", state: "prepared", prepared };
          }
          case "coin-confirm-launch": {
            exact(body, []);
            const confirmed = await port.confirmLaunch();
            return { action: "coin-confirm-launch", state: "confirmed", confirmed };
          }
          case "coin-set-rules": {
            exact(body, ["perDay", "streak"]);
            const rules = await port.setRules({
              perDay: safeInt(body.perDay, "per_day_invalid"),
              streak: boolField(body.streak),
            });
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
