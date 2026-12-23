import assert from "node:assert/strict";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";

export const PAIRING_CODE_TTL_MS = 24 * 60 * 60_000;
export const OPERATOR_SESSION_TTL_MS = 30 * 86_400_000;
export const MAX_PAIRING_ATTEMPTS = 10;
/** After the last allowed attempt, a new code is due this much later. */
export const PAIRING_LOCKOUT_MS = 30 * 60_000;
/** Node fires a timer above 2147483647 ms, about 24.8 days, at once. */
const LONGEST_TIMER_MS = 86_400_000;

export interface PairedOperatorClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export const defaultPairedOperatorClock: PairedOperatorClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface ReissuedPairingCode {
  pairingCode: string;
  expiresAt: number;
}

/** "finished" is permanent: setup closed, or a browser has paired once. */
export type PairingRenewalState = "waiting" | "due" | "finished";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest();

export function createPairedOperatorSession(
  initialSecret: Uint8Array,
  clock: PairedOperatorClock = defaultPairedOperatorClock,
) {
  assert(initialSecret.length === 32, "pairing_secret_length_invalid");
  // SHA-256 of the code. The code itself is never kept here.
  let pairing: Buffer | null = sha256(initialSecret);
  let pairingActivated = false;
  let pairingExpiresAt: number | null = null;
  let pairingGeneration = 1;
  let pairingAttempts = 0;
  // The limit would let any account on this server end root's link, and against
  // 256 random bits it protects nothing.
  let attemptsLimited = true;
  let pairingTimer: ReturnType<typeof setTimeout> | undefined;
  // When a new code is due. Unlike pairingExpiresAt, it survives
  // clearPairing, so renewal still works after a request cleared the code.
  let pairingWindowEndsAt: number | null = null;
  // Never reset. sessionState cannot serve here: it becomes "expired" when the
  // 30-day session ends, and renewal must not start again then.
  let everPaired = false;
  // A second look at the same request must not bring a used code back.
  let ownerLink: { codeSha256: string; expiresAt: number } | null = null;

  let sessionHash: Buffer | null = null;
  let sessionGeneration = 0;
  let sessionStartedAt: number | null = null;
  let sessionExpiresAt: number | null = null;
  let sessionState: "unpaired" | "paired" | "expired" = "unpaired";
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;

  let closed = false;

  function clearPairing() {
    if (pairingTimer !== undefined) {
      clock.clearTimeout(pairingTimer);
      pairingTimer = undefined;
    }
    if (pairing !== null) {
      pairing.fill(0);
      pairing = null;
    }
    pairingExpiresAt = null;
    pairingGeneration += 1;
  }

  function clearSession(nextState: "unpaired" | "expired") {
    if (sessionTimer !== undefined) {
      clock.clearTimeout(sessionTimer);
      sessionTimer = undefined;
    }
    if (sessionHash !== null) {
      sessionHash.fill(0);
      sessionHash = null;
    }
    sessionStartedAt = null;
    sessionExpiresAt = null;
    sessionState = nextState;
    sessionGeneration += 1;
  }

  function syncClock() {
    const now = clock.now();
    if (
      pairingActivated &&
      pairing !== null &&
      pairingExpiresAt !== null &&
      now >= pairingExpiresAt
    ) {
      clearPairing();
    }
    if (
      sessionState === "paired" &&
      sessionExpiresAt !== null &&
      now >= sessionExpiresAt
    ) {
      clearSession("expired");
    }
  }

  function schedulePairingExpiry(expectedGeneration: number) {
    pairingTimer = clock.setTimeout(() => {
      if (!closed && pairingGeneration === expectedGeneration) {
        clearPairing();
      }
    }, PAIRING_CODE_TTL_MS);
  }

  function scheduleSessionExpiry(expectedGeneration: number) {
    if (sessionExpiresAt === null) return;
    sessionTimer = clock.setTimeout(() => {
      if (closed || sessionGeneration !== expectedGeneration) return;
      syncClock();
      if (sessionGeneration === expectedGeneration) scheduleSessionExpiry(expectedGeneration);
    }, Math.min(LONGEST_TIMER_MS, Math.max(1, sessionExpiresAt - clock.now())));
  }

  /** The code with this SHA-256 replaces any earlier one. */
  function acceptPairing(digest: Buffer, limited = true): number {
    clearPairing();
    attemptsLimited = limited;
    pairing = digest;
    pairingAttempts = 0;
    pairingExpiresAt = pairingWindowEndsAt = clock.now() + PAIRING_CODE_TTL_MS;
    schedulePairingExpiry(pairingGeneration);
    return pairingExpiresAt;
  }

  function issuePairing(): ReissuedPairingCode {
    const fresh = randomBytes(32);
    const pairingCode = fresh.toString("base64url");
    const expiresAt = acceptPairing(sha256(fresh));
    fresh.fill(0);
    return { pairingCode, expiresAt };
  }

  function pairingRenewal(): PairingRenewalState {
    if (closed || everPaired) return "finished";
    // Only time makes a renewal due. The attempt limit brings that time
    // forward, but never makes a new code due at once.
    return pairingWindowEndsAt !== null && clock.now() >= pairingWindowEndsAt
      ? "due"
      : "waiting";
  }

  return {
    activateInitialPairing() {
      assert(!closed && !pairingActivated && pairing !== null, "pairing_already_activated");
      pairingActivated = true;
      pairingExpiresAt = pairingWindowEndsAt = clock.now() + PAIRING_CODE_TTL_MS;
      schedulePairingExpiry(pairingGeneration);
    },

    /** Also while a browser is paired, but then only after acceptOwnerLink:
     * pairing uses its code up, and every other new code ends the session. */
    canServePairingForm(): boolean {
      syncClock();
      return (
        !closed &&
        pairingActivated &&
        pairing !== null &&
        pairingExpiresAt !== null &&
        clock.now() < pairingExpiresAt &&
        (!attemptsLimited || pairingAttempts < MAX_PAIRING_ATTEMPTS)
      );
    },

    /** Why no code can be entered now. Null after a browser has connected. */
    pairingRefusal(): "expired" | "locked" | null {
      syncClock();
      if (closed || !pairingActivated || sessionState !== "unpaired") return null;
      if (pairing === null) return "expired";
      return attemptsLimited && pairingAttempts >= MAX_PAIRING_ATTEMPTS ? "locked" : null;
    },

    beginPairingAttempt(): { generation: number } {
      syncClock();
      assert(
        !closed &&
          pairingActivated &&
          pairing !== null &&
          pairingExpiresAt !== null &&
          (!attemptsLimited || ++pairingAttempts <= MAX_PAIRING_ATTEMPTS) &&
          clock.now() < pairingExpiresAt,
        "pairing_denied",
      );
      if (attemptsLimited && pairingAttempts === MAX_PAIRING_ATTEMPTS)
        pairingWindowEndsAt = Math.min(pairingWindowEndsAt!, clock.now() + PAIRING_LOCKOUT_MS);
      return { generation: pairingGeneration };
    },

    verifyPairingCandidate(generation: number, encoded: string): { nonceKey: string } {
      syncClock();
      assert(
        !closed &&
          pairingActivated &&
          pairing !== null &&
          pairingGeneration === generation &&
          pairingExpiresAt !== null &&
          clock.now() < pairingExpiresAt,
        "pairing_denied",
      );
      const candidate = Buffer.from(encoded, "base64url");
      const digest = sha256(candidate);
      try {
        assert(
          candidate.length === 32 &&
            candidate.toString("base64url") === encoded &&
            timingSafeEqual(digest, pairing),
          "pairing_denied",
        );
        return { nonceKey: "paired-" + digest.toString("hex") };
      } finally {
        candidate.fill(0);
      }
    },

    completePairing(generation: number) {
      syncClock();
      assert(
        !closed &&
          pairingActivated &&
          pairing !== null &&
          pairingGeneration === generation &&
          pairingExpiresAt !== null &&
          clock.now() < pairingExpiresAt,
        "pairing_denied",
      );
      everPaired = true;
      clearPairing();
      const rawSession = randomBytes(32);
      const nextHash = createHash("sha256").update(rawSession).digest();
      const cookieHex = rawSession.toString("hex");
      rawSession.fill(0);

      if (sessionHash !== null) {
        sessionHash.fill(0);
      }
      if (sessionTimer !== undefined) {
        clock.clearTimeout(sessionTimer);
        sessionTimer = undefined;
      }

      const now = clock.now();
      const ttlSeconds = Math.floor(OPERATOR_SESSION_TTL_MS / 1000);
      sessionHash = nextHash;
      sessionStartedAt = now;
      sessionExpiresAt = now + OPERATOR_SESSION_TTL_MS;
      sessionState = "paired";
      sessionGeneration += 1;
      scheduleSessionExpiry(sessionGeneration);

      return {
        cookieHeader: `pirate_operator_session=${cookieHex}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ttlSeconds}`,
        headers: {
          "X-Pirate-Session-Expires-At": String(sessionExpiresAt),
          "X-Pirate-Session-Started-At": String(sessionStartedAt),
          "X-Pirate-Session-Remaining-Seconds": String(ttlSeconds),
        },
      };
    },

    authenticateCookie(cookieHeader: string | undefined) {
      syncClock();
      assert(!closed && sessionState === "paired" && sessionHash !== null && sessionExpiresAt !== null, "operator_pairing_required");
      const supplied = cookieHeader
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("pirate_operator_session="))
        ?.slice("pirate_operator_session=".length);
      assert(supplied && /^[a-f0-9]{64}$/.test(supplied), "operator_session_denied");
      const raw = Buffer.from(supplied, "hex");
      const digest = createHash("sha256").update(raw).digest();
      raw.fill(0);
      try {
        assert(timingSafeEqual(digest, sessionHash), "operator_session_denied");
      } finally {
        digest.fill(0);
      }
      return {
        generation: sessionGeneration,
        startedAt: sessionStartedAt!,
        expiresAt: sessionExpiresAt,
      };
    },

    isSessionCurrent(generation: number): boolean {
      syncClock();
      return (
        !closed &&
        sessionState === "paired" &&
        sessionGeneration === generation &&
        sessionExpiresAt !== null &&
        clock.now() < sessionExpiresAt
      );
    },

    sessionResponseHeaders(generation: number): Record<string, string> | null {
      if (!this.isSessionCurrent(generation) || sessionStartedAt === null || sessionExpiresAt === null) {
        return null;
      }
      const remainingSeconds = Math.max(0, Math.ceil((sessionExpiresAt - clock.now()) / 1000));
      return {
        "X-Pirate-Session-Expires-At": String(sessionExpiresAt),
        "X-Pirate-Session-Started-At": String(sessionStartedAt),
        "X-Pirate-Session-Remaining-Seconds": String(remainingSeconds),
      };
    },

    reissuePairing(): ReissuedPairingCode {
      assert(!closed && pairingActivated, "operator_proxy_closed");
      clearSession("unpaired");
      return issuePairing();
    },

    /** Root asks for a link with this code. The paired browser stays connected
     * until the link is used. */
    acceptOwnerLink(codeSha256: string): { expiresAt: number } {
      assert(!closed && pairingActivated, "operator_proxy_closed");
      if (ownerLink?.codeSha256 !== codeSha256)
        ownerLink = { codeSha256, expiresAt: acceptPairing(Buffer.from(codeSha256, "hex"), false) };
      return { expiresAt: ownerLink.expiresAt };
    },

    isPaired(): boolean {
      syncClock();
      return !closed && sessionState === "paired";
    },

    pairingRenewal,

    /** Replace an expired code that nobody ever used. Every check and the
     * replacement happen in this one synchronous call, so a pairing cannot
     * complete in between. canIssue runs last, just before the code exists. */
    renewExpiredPairing(canIssue: () => boolean): ReissuedPairingCode | null {
      return pairingRenewal() === "due" && canIssue() ? issuePairing() : null;
    },

    isClosed(): boolean {
      return closed;
    },

    close() {
      closed = true;
      clearSession("unpaired");
      clearPairing();
    },
  };
}

export interface InteractivePairingTerminalOptions {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream & { isTTY?: boolean };
  isStopped(): boolean;
  reissuePairing(): Promise<ReissuedPairingCode>;
  onError(error: unknown): void;
}

/** Only an interactive foreground TTY pair (both input and output) may request
 * a fresh one-time pairing code, and only by typing the explicit `pair` command. */
export function attachInteractivePairingTerminal(
  options: InteractivePairingTerminalOptions,
): () => void {
  if (options.input.isTTY !== true || options.output.isTTY !== true) {
    return () => {};
  }
  const rl = createInterface({ input: options.input, terminal: false });
  let inFlight = false;
  let detached = false;

  const onLine = (line: string) => {
    if (detached || inFlight || options.isStopped()) return;
    if (line.trim() !== "pair") return;
    inFlight = true;
    void options
      .reissuePairing()
      .then(
        ({ pairingCode }) => {
          if (detached || options.isStopped()) return;
          options.output.write(
            `Fresh private pairing code (valid for 24 hours; previous browser session cleared): ${pairingCode}\n`,
          );
        },
        (error) => {
          if (!detached && !options.isStopped()) options.onError(error);
        },
      )
      .finally(() => {
        inFlight = false;
      });
  };

  rl.on("line", onLine);
  return () => {
    if (detached) return;
    detached = true;
    rl.removeListener("line", onLine);
    rl.close();
  };
}
