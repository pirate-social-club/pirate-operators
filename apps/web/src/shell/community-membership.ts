import type { CommunityJoinView } from "../api-contract.ts";
import { readableError, ShownError } from "../ui/readable-error.ts";

export interface MemberOwner {
  /** Local generation identity only. Never sent as ownership authority. */
  readonly key: string;
  readonly csrf: string;
  readonly wallet: string;
}
export interface MembershipState {
  readonly ownerKey: string | null;
  readonly join: CommunityJoinView | null;
  readonly joining: boolean;
  readonly joinUncertain: boolean;
  readonly error: string | null;
}
export class MemberActionError extends ShownError {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
class MemberRefusal extends Error {
  readonly view: CommunityJoinView;
  constructor(view: CommunityJoinView) {
    super(view.state === "blocked" ? view.correction : "You can’t do this.");
    this.view = view;
  }
}
export const acceptedJoin = (value: MembershipState): boolean =>
  value.join?.state === "accepted";

const empty = (key: string | null): MembershipState => ({
  ownerKey: key, join: null, joining: false, joinUncertain: false, error: null,
});
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function base(value: unknown, schema: string): asserts value is Record<string, unknown> {
  if (!record(value) || value.schema !== schema || !text(value.ownerScope) ||
    !integer(value.revision)) throw new ShownError("Something went wrong.");
}
export function decodeJoin(value: unknown): CommunityJoinView {
  base(value, "pirate.community-join/1");
  const valid = value.state === "not_joined" ||
    (value.state === "accepted" && record(value.receipt) &&
      text(value.receipt.joinId) && integer(value.receipt.acceptedAtMs)) ||
    (value.state === "unknown" && integer(value.retryAfterMs)) ||
    (value.state === "blocked" &&
      ["admission_refused", "policy_unavailable", "service_unavailable"].includes(String(value.reason)) &&
      text(value.correction));
  if (!valid) throw new ShownError("Something went wrong.");
  return value as unknown as CommunityJoinView;
}
/** One small owner-scoped controller. Server intent/journal owns durability.
 * No persistence, SDK construction, ownership parameters or automatic writes. */
export function createCommunityMembership(options: {
  owner: () => MemberOwner | null;
  fetch: typeof fetch;
  newKey: () => string;
  authLost: (status: 401 | 403 | "scope_changed") => void;
  changed: (state: MembershipState) => void;
  now?: () => number;
}) {
  let owner: MemberOwner | null = null, generation = 0, disposed = false;
  let state = empty(null), ownerScope: string | null = null;
  let joinTask: Promise<void> | null = null;
  let joinKey: string | null = null;
  let joinReadAt = 0, joinRevision = -1;
  const requests = new Set<AbortController>();
  const now = options.now ?? Date.now;
  const publish = (next: MembershipState) => { state = next; options.changed(next); };
  const update = (next: Partial<MembershipState>) => publish({ ...state, ...next });
  function sync() {
    if (disposed) return;
    const next = options.owner();
    if (next?.key === owner?.key && next?.csrf === owner?.csrf &&
      next?.wallet.toLowerCase() === owner?.wallet.toLowerCase()) return;
    generation++; joinTask = null;
    for (const request of requests) request.abort();
    requests.clear();
    owner = next ? { ...next } : null;
    ownerScope = null; joinKey = null;
    joinReadAt = 0; joinRevision = -1;
    publish(empty(owner?.key ?? null));
  }
  function capture() {
    sync();
    if (!owner) throw new MemberActionError("sign_in", "Sign in to join this community.");
    const current = { ...owner }, g = generation;
    return () => {
      sync();
      if (!owner || g !== generation || current.key !== owner.key ||
        current.csrf !== owner.csrf)
        throw new MemberActionError("stale", "This changed. Check again.");
      return current;
    };
  }
  async function request(path: string, guard: () => MemberOwner, body?: unknown) {
    const current = guard(), abort = new AbortController();
    requests.add(abort);
    const timeout = setTimeout(() => abort.abort(), 10000);
    try {
      const response = await options.fetch(path, {
        method: body === undefined ? "GET" : "POST",
        credentials: "same-origin", cache: "no-store", redirect: "error", signal: abort.signal,
        headers: body === undefined ? { Accept: "application/json" } :
          { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": current.csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      guard();
      if (abort.signal.aborted) throw new MemberActionError("unavailable", "Couldn’t confirm it. Check before you try again.");
      // Mask private state at the HTTP boundary, even for HTML/empty bodies.
      if (response.status === 401 || response.status === 403) {
        const status = response.status;
        clear(); ownerScope = null;
        options.authLost(status);
        throw new MemberActionError("sign_in", "You were signed out. Sign in again.");
      }
      const unavailable = () => new MemberActionError("unavailable",
        response.status === 429 ? "Still working. Check again in a moment." :
          "Couldn’t reach the community. Check again.");
      const result: unknown = await response.json().catch(() => { throw unavailable(); });
      guard();
      if (abort.signal.aborted) throw new MemberActionError("unavailable", "Couldn’t confirm it. Check before you try again.");
      if (!response.ok) {
        // Actual producer refusals use 503/422, not success status. No other
        // error-status body may manufacture accepted/queued/consumed facts.
        try {
          const value = decodeJoin(result);
          if (response.status >= 400 && value.state === "blocked") throw new MemberRefusal(value);
        } catch (error) { if (error instanceof MemberRefusal) throw error; }
        throw unavailable();
      }
      return result;
    } finally { clearTimeout(timeout); requests.delete(abort); }
  }
  function acceptScope(value: CommunityJoinView) {
    if (ownerScope !== null && value.ownerScope !== ownerScope) {
      clear(); ownerScope = null;
      options.authLost("scope_changed");
      throw new MemberActionError("sign_in", "You were signed out. Sign in again.");
    }
    if (value.revision < joinRevision) throw new ShownError("The community returned an older revision. Check again.");
    ownerScope = value.ownerScope;
    joinRevision = value.revision;
  }
  const message = (error: unknown) => readableError(error, "Check again.");
  const stale = (error: unknown) => error instanceof MemberActionError &&
    (error.code === "stale" || error.code === "sign_in");
  async function readJoin(guard: () => MemberOwner) {
    if (now() < joinReadAt) return;
    const value = decodeJoin(await request("/api/community/join", guard));
    guard(); acceptScope(value);
    if (state.join?.state === "accepted" && value.state !== "accepted")
      throw new ShownError("Couldn’t confirm it. Check again.");
    joinReadAt = value.state === "unknown" ? now() + value.retryAfterMs : 0;
    update({ join: value, joinUncertain: value.state === "unknown" });
  }
  function failure(error: unknown, guard: () => MemberOwner, fields: Partial<MembershipState>) {
    if (stale(error)) return;
    try {
      guard();
      if (error instanceof MemberRefusal && error.view.state === "blocked") {
        const value = error.view;
        acceptScope(value);
        update({ join: acceptedJoin(state) ? state.join : value, error: value.correction });
      } else update({ ...fields, error: message(error) });
    } catch (validation) {
      if (stale(validation)) return;
      try { guard(); update({ ...fields, error: message(validation) }); }
      catch { /* No obsolete owner/view or foreign refusal can install data. */ }
    }
  }
  async function loadJoinAction() {
    let guard: () => MemberOwner;
    try { guard = capture(); } catch { return; }
    if (state.joining) return;
    update({ joining: true, error: null });
    try { await readJoin(guard); }
    catch (error) { failure(error, guard, { joinUncertain: true }); }
    finally { try { guard(); update({ joining: false }); } catch { /* obsolete read */ } }
  }
  async function joinAction() {
    let guard: () => MemberOwner;
    try { guard = capture(); } catch { return; }
    if (state.joining) return;
    if (state.join?.state === "accepted" || state.join?.state === "unknown") return loadJoinAction();
    update({ joining: true, error: null });
    try {
      // Confirm current policy/state before the explicit first write.
      await readJoin(guard);
      if (state.join?.state !== "not_joined") return;
      joinKey ??= options.newKey();
      update({ joinUncertain: true });
      let answered = true;
      try { await request("/api/community/join", guard, { idempotencyKey: joinKey }); }
      catch (error) {
        if (stale(error) || error instanceof MemberRefusal) throw error;
        answered = false; /* lost ACK: read, never reissue */
      }
      guard();
      await readJoin(guard); // Only this observational accepted readback sets Joined.
      if (!answered && (state.join as CommunityJoinView | null)?.state === "not_joined")
        update({ error: "That didn’t work. Try again." });
    } catch (error) { failure(error, guard, { joinUncertain: true }); }
    finally { try { guard(); update({ joining: false }); } catch { /* obsolete write */ } }
  }
  async function loadJoin() {
    sync();
    if (joinTask) return joinTask;
    const task = loadJoinAction(); joinTask = task;
    try { await task; } finally { if (joinTask === task) joinTask = null; }
  }
  async function join() {
    let guard: () => MemberOwner;
    try { guard = capture(); } catch { return; }
    // An explicit click may arrive while sign-in's observational read is in
    // flight. Wait for that read, then keep this same explicit intent.
    if (joinTask) await joinTask;
    try { guard(); } catch { return; }
    if (joinTask) return joinTask;
    const task = joinAction(); joinTask = task;
    try { await task; } finally { if (joinTask === task) joinTask = null; }
  }
  function clear() {
    generation++;
    for (const request of requests) request.abort();
    requests.clear(); joinTask = null; owner = null; joinKey = null;
    publish(empty(null));
  }
  return {
    sync, loadJoin, join, clear,
    state: () => { sync(); return state; },
    dispose: () => { if (!disposed) { clear(); disposed = true; } },
  };
}
