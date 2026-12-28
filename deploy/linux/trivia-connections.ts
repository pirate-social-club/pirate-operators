import { randomBytes } from "node:crypto";
import { exact, insist, text } from "../../packages/community/common.ts";
import { creditProblem, preferenceError, routerCredit, type RouterCheck, type TriviaPreferences } from "../../packages/community/trivia-settings.ts";
import { openTriviaVault, secret, type Sealed, type VaultInput } from "./trivia-vault.ts";

interface TriviaView {
  generation: number;
  requestId: string | null;
  /** The last four characters of the saved key, if it is long enough to show them. */
  ending?: string;
  saved: (TriviaPreferences & { check: RouterCheck }) | null;
}
interface GeniusView extends Omit<TriviaView, "saved"> { saved: true | null }
// The Directory's controllerRevision under which this slot was last written.
// Records from before it was kept have none. It never leaves the vault.
interface Slot<View> { view: View; credential: Sealed | null; controller?: string }
interface Records {
  generation: number;
  genius: Slot<GeniusView>;
  router: Slot<TriviaView>;
}
interface Pending {
  id: string;
  controller: string;
  generation: number;
  expires: number;
  bytes: Buffer;
  replacement: boolean;
  check?: RouterCheck;
}
type Failure = "offline" | "rejected";
interface Outcome {
  state: "ok" | "review" | "connection-saved" | Failure;
  checkId?: string;
  check?: RouterCheck;
}

const lifetime = 15 * 60_000;
const invalid = "trivia_record_invalid";
const stale = "trivia_generation_changed";
const expired = "trivia_check_expired";

// The host lease excludes other processes. Serialize only the read/modify/write
// section across both pages and any reopened handles under that lease.
const writers = new WeakMap<VaultInput["lease"], Promise<void>>();
async function update<T>(lease: VaultInput["lease"], write: () => Promise<T>) {
  const prior = writers.get(lease);
  const { promise, resolve } = Promise.withResolvers<void>();
  writers.set(lease, promise);
  try {
    await prior;
    return await write();
  } finally {
    resolve();
    if (writers.get(lease) === promise) writers.delete(lease);
  }
}

// No default transport, key export, activation or generation. The calling
// server must authorize access before handing out either provider's actions.
export async function openTriviaConnections(input: VaultInput & {
  verifyToken: (token: string) => Promise<"ok" | Failure>;
  verifyKey: (key: string) => Promise<RouterCheck | Failure>;
  now?: () => number;
  // The Directory's trusted controllerRevision, read with the controller. Only
  // a transfer raises it. A key works under the revision it was typed in for.
  controllerRevision: () => string;
  // The installation rechecks this page's authority after async operations.
  authorize?: () => void;
  beforeReplace?: () => () => void;
}) {
  const vault = await openTriviaVault(input);
  const now = input.now ?? Date.now;
  let disposed = false;
  function live() {
    insist(!disposed, "trivia_connections_disposed", 409);
    input.authorize?.();
  }
  function currentController() {
    const revision = input.controllerRevision();
    insist(/^[1-9]\d{0,19}$/.test(revision), "trivia_controller_unavailable", 503);
    return revision;
  }

  async function verify<T>(check: (value: string) => Promise<T>, value: string): Promise<T | "offline"> {
    try { return await check(value); } catch { return "offline"; }
  }

  // Another controller's slot reads as never saved, so no action can open its
  // key and the next save drops it. Only the generation stays, for ordering.
  const unowned = (generation: number) => ({ view: { generation, requestId: null, saved: null }, credential: null });
  async function load(): Promise<Records> {
    live();
    const record = await vault.read();
    live();
    const controller = currentController();
    const generation = record?.generation ?? 0;
    if (record?.format === "independent") {
      const records: Records = JSON.parse(record.json);
      insist(records.generation === generation, invalid, 503);
      for (const { view, credential } of [records.genius, records.router]) {
        insist(Number.isSafeInteger(view.generation) && view.generation >= 0 && view.generation <= generation &&
          !!view.saved === !!credential, invalid, 503);
      }
      if (records.genius.controller !== controller) records.genius = unowned(records.genius.view.generation);
      if (records.router.controller !== controller) records.router = unowned(records.router.view.generation);
      return records;
    }

    // The old pair never named a controller. Check it without writing or
    // opening either inner credential, and keep only its generation.
    if (record) {
      const pair: { view: TriviaView; genius: Sealed | null; router: Sealed | null } = JSON.parse(record.json);
      insist(pair.view.generation === generation && !!pair.genius === !!pair.view.saved &&
        !!pair.router === !!pair.view.saved, invalid, 503);
    }
    return { generation, genius: unowned(generation), router: unowned(generation) };
  }

  function connection(kind: "genius" | "router") {
    let pending: Pending | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sequence = 0, checks = 0;
    function clear() {
      sequence++;
      clearTimeout(timer);
      pending?.bytes.fill(0);
      pending = undefined;
    }
    function current(id: unknown, generation: number) {
      insist(pending && pending.id === id && pending.generation === generation &&
        pending.controller === currentController() && pending.expires > now(), expired, 409);
      return pending;
    }
    function offer(draft: Pending, state: "ok" | "review"): Outcome {
      draft.id = randomBytes(24).toString("hex");
      return { state, checkId: draft.id, ...(draft.check ? { check: structuredClone(draft.check) } : {}) };
    }

    async function act(body: Record<string, unknown>): Promise<Outcome> {
      live();
      const fields = (...keys: string[]) => exact(body, ["op", "generation", ...keys]);
      const { op, generation, checkId } = body;
      insist(Number.isSafeInteger(generation) && typeof generation === "number" && generation >= 0, stale, 409);
      const turn = sequence, previousCheck = checks;
      // Taken once. A transfer at any later point ends the action, or leaves
      // a record that names the earlier controller and is of no use.
      const controller = currentController();
      const steady = () => {
        live();
        insist(currentController() === controller, stale, 409);
      };
      if (op === "skip") {
        fields();
        // Check the generation and cancel together under the writer lock.
        // A replacement already holding it wins and makes this skip stale.
        return update(input.lease, async (): Promise<Outcome> => {
          insist((await load())[kind].view.generation === generation, stale, 409);
          checks++;
          clear();
          return { state: "ok" };
        });
      }
      const slot = (await load())[kind];
      steady();
      insist(slot.view.generation === generation, stale, 409);
      if (op === "check" || op === "refresh") {
        if (op === "check") fields("secret");
        else fields();
        const entered = op === "check" ? secret(body.secret) : undefined;
        const credential = slot.credential;
        insist(entered || credential, "trivia_key_required", 409);
        insist(previousCheck === checks, expired, 409);
        checks++;
        clear();
        const started = sequence;
        const ensureCurrent = () => {
          steady();
          insist(started === sequence, expired, 409);
        };
        const value = entered ?? await vault.withKey(async key => {
          ensureCurrent();
          return vault.unseal(key, kind, generation, credential!);
        });
        ensureCurrent();
        const result = kind === "genius" ? await verify(input.verifyToken, value) : await verify(input.verifyKey, value);
        insist((await load())[kind].view.generation === generation, stale, 409);
        ensureCurrent();
        if (result === "offline" || result === "rejected") return { state: result };
        pending = {
          id: "", controller, generation, expires: now() + lifetime, bytes: Buffer.from(value),
          replacement: op === "check", ...(result === "ok" ? {} : { check: result }),
        };
        timer = setTimeout(clear, lifetime);
        timer.unref();
        return offer(pending, "ok");
      }

      insist(op === "save" || op === "disconnect", "unknown_trivia_action", 404);
      if (op === "disconnect") {
        fields("requestId");
        insist(slot.view.saved, stale, 409);
      } else if (kind === "genius") fields("requestId", "checkId");
      else fields("requestId", "checkId", "model", "dailyCents", "maxCents");
      const requestId = text(body.requestId, 32);
      insist(/^[a-f0-9]{32}$/.test(requestId) && requestId !== slot.view.requestId, "trivia_request_invalid", 409);

      const draft = op === "save" ? current(checkId, generation) : undefined;
      let settings: TriviaView["saved"] = null;
      if (draft && kind === "router") {
        const check = await verify(input.verifyKey, draft.bytes.toString());
        live();
        current(checkId, generation);
        if (typeof check === "string") {
          if (check === "rejected") clear();
          return { state: check };
        }
        const { dailyCents, model } = body;
        const selected = check.models.find(item => item.id === model);
        const quoted = draft.check?.models.find(item => item.id === model);
        if (!selected || !quoted || selected.questionCents === undefined || quoted.questionCents === undefined ||
            !Number.isSafeInteger(selected.questionCents) || selected.questionCents < 1 ||
            !Number.isSafeInteger(quoted.questionCents) || quoted.questionCents < 1 ||
            selected.questionCents > quoted.questionCents || selected.maxCents > quoted.maxCents || body.maxCents !== quoted.maxCents ||
            typeof dailyCents !== "number" || !Number.isSafeInteger(dailyCents) || dailyCents < 1 ||
            preferenceError(selected, dailyCents) ||
            (draft.replacement && (routerCredit(check).cents === null || creditProblem(check, Math.max(100, selected.maxCents))))) {
          draft.check = check;
          return offer(draft, "review");
        }
        settings = { dailyCents, model: selected.id, check };
      }

      return update(input.lease, async (): Promise<Outcome> => {
        const records = await load();
        steady();
        insist(records[kind].view.generation === generation, stale, 409);
        const typed = draft?.bytes.toString() ?? "";
        const view = { generation: generation + 1, requestId, ...(typed.length >= 10 ? { ending: typed.slice(-4) } : {}) };
        records.generation++;
        insist(Number.isSafeInteger(records.generation), invalid, 503);
        function guard() {
          steady();
          if (draft) current(checkId, view.generation - 1);
        }
        const record = await vault.withKey(async key => {
          guard();
          const credential = draft ? vault.seal(key, kind, view.generation, secret(draft.bytes.toString())) : null;
          if (kind === "genius") records.genius = { view: { ...view, saved: draft ? true : null }, credential, controller };
          else records.router = { view: { ...view, saved: settings }, credential, controller };
          const format = "independent";
          return {
            generation: records.generation, format,
            ...vault.seal(key, format, records.generation, JSON.stringify(records)),
          };
        });
        await input.lease.assertHeld();
        guard();
        const settled = input.beforeReplace?.();
        try { await vault.replace(record); }
        finally { settled?.(); }
        // A newer generation may already have a check while directory sync
        // is finishing. Never wipe its pending credential.
        if (sequence === turn || pending?.generation === generation) clear();
        return { state: "connection-saved" };
      });
    }
    return { act, clear };
  }

  const genius = connection("genius"), router = connection("router");
  return {
    async snapshot() {
      // Both slots come from one authenticated version of the settings file.
      // The caller compares the controller again whenever it uses them.
      const controller = currentController();
      const { genius, router } = await load();
      return { controller, genius: genius.view, router: router.view };
    },
    genius: { read: async () => (await load()).genius.view, act: genius.act },
    openrouter: { read: async () => (await load()).router.view, act: router.act },
    /** Hands the saved key to one provider request. Only the present controller's own key. */
    async use<T>(kind: "genius" | "router", generation: number, run: (value: string) => Promise<T>) {
      const controller = currentController();
      const { view, credential } = (await load())[kind];
      const steady = () => insist(!disposed && currentController() === controller, stale, 409);
      insist(credential && view.generation === generation, stale, 409);
      const value = await vault.withKey(async key => {
        steady();
        return vault.unseal(key, kind, generation, credential);
      });
      steady();
      return run(value);
    },
    async dispose() {
      disposed = true;
      genius.clear();
      router.clear();
      // A rename past the last guard cannot be recalled. Drain it on close.
      await writers.get(input.lease);
    },
  };
}
