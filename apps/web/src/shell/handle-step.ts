import {
  canonicalHandleLabel, PirateNamesError, type PirateNameClaimView, type PirateNamesPort,
} from "./pirate-names.ts";

/** offer: once after the first sign-in, closable. profile: Claim handle, closable.
 * required: a public action without a handle; it cannot be closed until the
 * handle settles or the service fails (then the action continues as the
 * account's fallback name). A slow chain is neither. */
export type HandleSheetMode = "offer" | "profile" | "required";
export type HandlePhase =
  | "suggesting" | "editing" | "checking" | "available" | "taken" | "invalid"
  | "quote-retry" | "getting" | "done" | "failed";
export type HandleInvalid = "characters" | "hyphens";

export interface HandleStepState {
  readonly owner: string | null;
  /** on only after `GET /api/pirate-names/mine` answered for this owner. */
  readonly service: "unknown" | "on" | "off";
  readonly tld: string;
  readonly claim: PirateNameClaimView | null;
  readonly mode: HandleSheetMode | null;
  readonly phase: HandlePhase;
  /** The claim is accepted and the chain has not settled it yet. This is not
   * a failure and can take several minutes. */
  readonly confirming: boolean;
  readonly invalid: HandleInvalid | null;
  readonly label: string;
  /** The required sheet failed; public actions go through without a handle. */
  readonly fallback: boolean;
}

export const emptyHandleStep = (owner: string | null): HandleStepState => ({
  owner, service: "unknown", tld: "pirate", claim: null, mode: null,
  phase: "suggesting", confirming: false, invalid: null, label: "", fallback: false,
});
/** Whether the sheet offers a way out. */
export const canCloseHandle = (state: HandleStepState): boolean =>
  state.mode !== "required" || state.phase === "failed" || state.phase === "quote-retry";
export const hasHandle = (state: HandleStepState): boolean => state.claim?.state === "consumed";
export const canGetHandle = (state: HandleStepState): boolean =>
  state.owner !== null && state.service === "on" && !hasHandle(state);
/** The public-action gate. */
export const needsHandle = (state: HandleStepState): boolean =>
  canGetHandle(state) && !state.fallback;

/** Local check while typing. `short` is neutral: the person is still typing. */
export function labelProblem(value: string): "short" | HandleInvalid | null {
  if (/[^a-z0-9-]/.test(value) || value.length > 63) return "characters";
  if (value.startsWith("-") || (value[2] === "-" && value[3] === "-")) return "hyphens";
  if (!canonicalHandleLabel(value)) return "short";
  return null;
}

/** The service answered and will not answer otherwise. A missing answer, a busy
 * service or an unreadable reply says nothing about the claim, so a few of
 * those are tolerated before the sheet gives up. */
const refusedRead = (error: unknown): boolean =>
  error instanceof PirateNamesError && error.status >= 400 && error.status < 500 &&
  error.status !== 408 && error.status !== 429;
const MAX_FAILED_READS = 5;

const takenReasons = new Set(["name_taken", "name_reserved", "not_free", "invalid_label"]);

export function createHandleStep(options: {
  owner: () => string | null;
  names: PirateNamesPort;
  newKey: () => string;
  changed: (state: HandleStepState) => void;
  offered: (owner: string) => boolean;
  markOffered: (owner: string) => void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  now?: () => number;
  quoteDelayMs?: number;
  /** Between reads of a claim that was only just made. */
  pollMs?: number;
  /** Between reads once the claim is known to be slow. */
  slowPollMs?: number;
  /** How long a claim may be pending before the sheet says so. */
  slowAfterMs?: number;
}) {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 2000, slowPollMs = options.slowPollMs ?? 5000,
    slowAfterMs = options.slowAfterMs ?? 30_000;
  let state = emptyHandleStep(null), generation = 0, sheet = 0, disposed = false;
  let quoteTimer: unknown, pollTimer: unknown, polling: string | null = null;
  let attempt: { label: string; key: string } | null = null;
  const publish = (next: HandleStepState) => { state = next; options.changed(next); };
  const update = (next: Partial<HandleStepState>) => publish({ ...state, ...next });
  const current = (g: number) => !disposed && g === generation;
  const sheetCurrent = (g: number, s: number) => current(g) && s === sheet && state.mode !== null;

  function stopTimers() {
    if (quoteTimer !== undefined) clearTimer(quoteTimer);
    if (pollTimer !== undefined) clearTimer(pollTimer);
    quoteTimer = pollTimer = undefined; polling = null;
  }
  function sync() {
    if (disposed) return;
    const owner = options.owner();
    if (owner === state.owner) return;
    generation++; sheet++; attempt = null;
    stopTimers();
    publish(emptyHandleStep(owner));
    if (owner) void refresh();
  }
  async function refresh() {
    const g = generation, owner = state.owner;
    if (!owner) return;
    try {
      const mine = await options.names.mine();
      if (!current(g)) return;
      update({ service: "on", tld: mine.tld, claim: mine.claim });
      if (mine.claim?.state === "pending") watch(mine.claim.requestId);
      if (!mine.claim || mine.claim.state === "expired-unconsumed") {
        if (state.mode === null && !options.offered(owner)) {
          options.markOffered(owner);
          void open("offer", true);
        }
      }
    } catch {
      if (current(g)) update({ service: "off" });
    }
  }
  /** Follows one original claim until it settles, however long the chain takes.
   * The sheet never says the handle is yours before the service reports
   * `consumed`, and never says it failed while the service reports `pending`. */
  function watch(requestId: string) {
    if (polling === requestId) return;
    if (pollTimer !== undefined) clearTimer(pollTimer);
    polling = requestId;
    const g = generation, started = now();
    let failures = 0;
    const tick = async () => {
      pollTimer = undefined;
      if (!current(g) || polling !== requestId) return;
      let view: PirateNameClaimView;
      try {
        view = await options.names.claimStatus(requestId);
        if (view.requestId !== requestId) throw new PirateNamesError("invalid_response", 502);
        failures = 0;
      } catch (error) {
        if (!current(g) || polling !== requestId) return;
        if (refusedRead(error) || ++failures >= MAX_FAILED_READS) {
          polling = null;
          update({ confirming: false, phase: state.phase === "getting" ? "failed" : state.phase });
        } else again();
        return;
      }
      if (!current(g) || polling !== requestId) return;
      if (view.state !== "pending") { polling = null; settle(view); return; }
      if (!state.confirming && now() - started >= slowAfterMs) update({ confirming: true });
      again();
    };
    const again = () => {
      pollTimer = setTimer(() => void tick(), now() - started < slowAfterMs ? pollMs : slowPollMs);
    };
    again();
  }
  function settle(view: PirateNameClaimView) {
    if (view.state === "consumed") {
      attempt = null;
      if (state.mode === "required") { sheet++; update({ claim: view, confirming: false, mode: null, phase: "suggesting", label: "" }); }
      else update({ claim: view, confirming: false, phase: state.mode ? "done" : state.phase, label: view.label });
    } else if (view.state === "pending") {
      update({ claim: view, phase: state.mode ? "getting" : state.phase, label: view.label });
      watch(view.requestId);
    } else {
      attempt = null;
      update({ claim: view, confirming: false, phase: state.mode && state.phase === "getting" ? "failed" : state.phase });
    }
  }
  async function open(mode: HandleSheetMode, skipMineCheck = false) {
    sync();
    if (!canGetHandle(state)) return;
    if (state.mode !== null) {
      if (mode === "required" && state.mode !== "required") update({ mode });
      return;
    }
    const g = generation, s = ++sheet;
    update({ mode, phase: "suggesting", label: "", invalid: null });
    // Re-read the account first unless refresh() just checked it moments ago.
    if (!skipMineCheck) {
      try {
        const mine = await options.names.mine();
        if (!sheetCurrent(g, s)) return;
        update({ claim: mine.claim });
        if (mine.claim?.state === "consumed") { settle(mine.claim); return; }
        if (mine.claim?.state === "pending") { settle(mine.claim); return; }
      } catch {
        if (!sheetCurrent(g, s)) return;
        update({ phase: "failed" });
        return;
      }
    }
    try {
      const suggestion = await options.names.suggest();
      if (!sheetCurrent(g, s) || state.phase !== "suggesting" || state.label !== "") return;
      update({ label: suggestion.label, phase: "available", tld: suggestion.tld });
    } catch {
      if (sheetCurrent(g, s) && state.phase === "suggesting") update({ phase: "failed" });
    }
  }
  function input(value: string) {
    if (state.mode === null || ["getting", "done", "failed"].includes(state.phase)) return;
    if (quoteTimer !== undefined) clearTimer(quoteTimer);
    quoteTimer = undefined;
    const g = generation, s = ++sheet;
    const problem = labelProblem(value);
    if (problem === "short") {
      update({ label: value, phase: "editing", invalid: null });
      // A last hyphen may just be typing; say the rule once the person pauses.
      if (value.length >= 8 && value.endsWith("-"))
        quoteTimer = setTimer(() => {
          quoteTimer = undefined;
          if (sheetCurrent(g, s) && state.label === value) update({ phase: "invalid", invalid: "hyphens" });
        }, options.quoteDelayMs ?? 300);
      return;
    }
    if (problem) { update({ label: value, phase: "invalid", invalid: problem }); return; }
    update({ label: value, phase: "checking", invalid: null });
    quoteTimer = setTimer(async () => {
      quoteTimer = undefined;
      try {
        const quote = await options.names.quote(value);
        if (!sheetCurrent(g, s) || state.label !== value) return;
        if (quote.eligible) update({ phase: "available" });
        else if (quote.reason === "budget_exhausted") update({ phase: "failed" });
        else if (takenReasons.has(String(quote.reason))) update({ phase: "taken" });
        else update({ phase: "failed" });
      } catch (error) {
        if (!sheetCurrent(g, s) || state.label !== value) return;
        if (error instanceof PirateNamesError && error.code === "invalid_label")
          update({ phase: "invalid", invalid: "characters" });
        else update({ phase: refusedRead(error) ? "failed" : "quote-retry" });
      }
    }, options.quoteDelayMs ?? 300);
  }
  async function submit() {
    if (state.mode === null) return;
    if (state.phase === "quote-retry") {
      // Recheck only. Claiming still takes a separate confirmation.
      input(state.label);
      return;
    }
    if (state.phase !== "available") return;
    const label = state.label, g = generation, s = sheet;
    // A retry of the same label reuses the original idempotency key.
    if (attempt?.label !== label) attempt = { label, key: options.newKey() };
    const key = attempt.key;
    update({ phase: "getting" });
    try {
      const view = await options.names.claim(label, key);
      if (!current(g)) return;
      if (view.label !== label) throw new PirateNamesError("invalid_response", 502);
      settle(view);
    } catch (error) {
      if (!current(g)) return;
      const code = error instanceof PirateNamesError ? error.code : "unavailable";
      if (code === "name_taken" || code === "name_reserved" || code === "not_free") attempt = null;
      if (s !== sheet || state.mode === null) return;
      if (code === "name_taken" || code === "name_reserved" || code === "not_free") update({ phase: "taken" });
      else if (code === "invalid_label") { attempt = null; update({ phase: "invalid", invalid: "characters" }); }
      else update({ phase: "failed" });
    }
  }
  function close() {
    if (state.mode === null) return;
    if (!canCloseHandle(state)) return;
    if (quoteTimer !== undefined) clearTimer(quoteTimer);
    quoteTimer = undefined; sheet++;
    update({
      mode: null, phase: "suggesting", label: "", invalid: null,
      fallback: state.fallback || state.mode === "required",
    });
  }
  /** The person left the public flow; the required sheet goes with it. */
  function release() {
    if (state.mode !== "required") return;
    if (quoteTimer !== undefined) clearTimer(quoteTimer);
    quoteTimer = undefined; sheet++;
    update({ mode: null, phase: "suggesting", label: "", invalid: null });
  }
  return {
    sync, refresh, open, input, submit, close, release,
    state: () => state,
    dispose() { disposed = true; generation++; stopTimers(); },
  };
}
