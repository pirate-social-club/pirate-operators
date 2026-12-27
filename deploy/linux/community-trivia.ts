import { randomBytes } from "node:crypto";
import { exact, insist, text } from "../../packages/community/common.ts";
import {
  creditProblem, preferenceError, routerCredit, type RouterCheck, type TriviaPreferences,
} from "../../packages/community/trivia-settings.ts";
import type { OperationLease } from "./backend-state.ts";
import { checkGenius, type GeniusTransport } from "./genius-trivia.ts";
import { checkRouter } from "./trivia-router.ts";
import { openTriviaVault, secret, type Sealed, type TriviaCustody } from "./trivia-vault.ts";

export type { TriviaCustody } from "./trivia-vault.ts";
export interface TriviaView {
  generation: number;
  requestId: string | null;
  saved: (TriviaPreferences & { check: RouterCheck }) | null;
}
export interface TriviaOutcome {
  action: "trivia-setup";
  state: "ok" | "offline" | "rejected" | "connection-saved" | "review";
  checkId?: string;
  check?: RouterCheck;
}

interface Connection {
  view: TriviaView;
  genius: Sealed | null;
  router: Sealed | null;
}
interface Pending {
  generation: number;
  checkId: string;
  expires: number;
  genius?: Buffer;
  router?: Buffer;
  check?: RouterCheck;
}

const lifetime = 15 * 60_000;
const previousChanged = "trivia_generation_changed";

// Only the paired setup can use this service. There is no Worker binding,
// generation endpoint, activation flag, or interface for reading either key.
export async function openCommunityTrivia(input: TriviaCustody & {
  root: string; lease: OperationLease; installationId: string; send?: GeniusTransport; now?: () => number;
}) {
  const { lease } = input;
  const vault = await openTriviaVault(input);
  const { withKey, seal, unseal } = vault;
  const now = input.now ?? Date.now;
  const send = input.send ?? ((request: Request) => fetch(request));
  let pending: Pending | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(timer);
    pending?.genius?.fill(0);
    pending?.router?.fill(0);
    pending = undefined;
  }
  function stage(generation: number, genius?: string) {
    clear();
    pending = {
      generation, checkId: randomBytes(24).toString("hex"), expires: now() + lifetime,
      ...(genius ? { genius: Buffer.from(genius) } : {}),
    };
    timer = setTimeout(clear, lifetime);
    timer.unref();
    return pending;
  }
  function current(id: unknown, generation: number) {
    insist(pending && pending.checkId === id && pending.generation === generation && pending.expires > now(),
      "trivia_check_expired", 409);
    return pending;
  }
  async function load(wait = true): Promise<Connection> {
    const record = await vault.read(wait);
    if (!record) return { view: { generation: 0, requestId: null, saved: null }, genius: null, router: null };
    insist(record.format === undefined, "trivia_record_upgraded", 409);
    const connection: Connection = JSON.parse(record.json);
    insist(connection.view.generation === record.generation, "trivia_record_invalid", 503);
    return connection;
  }
  async function read(wait = true) { return (await load(wait)).view; }
  const outcome = (state: TriviaOutcome["state"], extra: Partial<Pick<TriviaOutcome, "check" | "checkId">> = {}): TriviaOutcome =>
    ({ action: "trivia-setup", state, ...extra });

  // The paired server serializes actions. Check its generation and the pending
  // pair again after provider I/O, immediately before the durable replacement.
  async function act(body: Record<string, unknown>): Promise<TriviaOutcome> {
    const before = await load();
    const { generation, saved } = before.view;
    insist(body.generation === generation, previousChanged, 409);
    const { op, checkId } = body;
    const fields = (...keys: string[]) => exact(body, ["op", "generation", ...keys]);
    const requestId = () => {
      const id = text(body.requestId, 32);
      insist(/^[a-f0-9]{32}$/.test(id) && id !== before.view.requestId, "trivia_request_invalid", 409);
      return id;
    };
    const prior = async (purpose: "genius" | "router") => {
      const sealed = before[purpose];
      insist(sealed, "trivia_key_required", 409);
      return withKey(async key => unseal(key, purpose, generation, sealed));
    };
    async function store(id: string, next: TriviaView["saved"], genius?: string, router?: string) {
      const version = generation + 1;
      const record = await withKey(async key => {
        const connection: Connection = {
          view: { generation: version, requestId: id, saved: next },
          genius: next ? seal(key, "genius", version, secret(genius)) : null,
          router: next ? seal(key, "router", version, secret(router)) : null,
        };
        return { generation: version, ...seal(key, "connection", version, JSON.stringify(connection)) };
      });
      insist((await read()).generation === generation, previousChanged, 409);
      await lease.assertHeld();
      if (checkId != null) current(checkId, generation);
      await vault.replace(record);
      clear();
      return outcome("connection-saved");
    }
    if (op === "disconnect") {
      fields("requestId");
      insist(saved, previousChanged, 409);
      return store(requestId(), null);
    }
    if (op === "cancel") {
      fields("checkId");
      current(checkId, generation);
      clear();
      return outcome("ok");
    }
    if (op === "genius") {
      fields("requestId", "secret");
      const id = requestId(), token = secret(body.secret);
      const result = await checkGenius(token, send);
      if (result !== "ok") return outcome(result === "declined" ? "rejected" : "offline");
      if (saved) return store(id, saved, token, await prior("router"));
      return outcome("ok", { checkId: stage(generation, token).checkId });
    }
    insist(op === "router" || op === "refresh" || op === "save", "unknown_trivia_action", 404);
    if (op === "save") fields("checkId", "requestId", "model", "dailyCents", "maxCents");
    else if (op === "router") fields("checkId", "secret");
    else fields("checkId");
    const draft = checkId === null && saved ? undefined : current(checkId, generation);
    const id = op === "save" ? requestId() : undefined;
    const router = op === "router" ? secret(body.secret) : draft?.router?.toString() ?? await prior("router");
    const check = await checkRouter(router, send, now());
    if (typeof check === "string") return outcome(check);
    if (draft) current(checkId, generation);
    if (op === "router") {
      const pair = draft ?? stage(generation);
      pair.router?.fill(0);
      pair.router = Buffer.from(router);
      pair.check = check;
      pair.checkId = randomBytes(24).toString("hex");
      return outcome("ok", { check, checkId: pair.checkId });
    }
    if (op === "refresh") {
      const pair = draft ?? stage(generation);
      pair.check = check;
      pair.checkId = randomBytes(24).toString("hex");
      return outcome("ok", { check, checkId: pair.checkId });
    }
    const { model, dailyCents } = body;
    const selected = check.models.find(item => item.id === model);
    const quoted = (draft?.check ?? saved?.check)?.models.find(item => item.id === model);
    const initial = !saved || !!draft?.router;
    if (!selected || !quoted || selected.maxCents > quoted.maxCents ||
        body.maxCents !== quoted.maxCents ||
        typeof dailyCents !== "number" || !Number.isSafeInteger(dailyCents) || dailyCents < 1 ||
        preferenceError(selected, dailyCents) ||
        (initial && (routerCredit(check).cents === null || creditProblem(check, Math.max(100, selected.maxCents))))) {
      const pair = draft ?? stage(generation);
      pair.check = check;
      pair.checkId = randomBytes(24).toString("hex");
      return outcome("review", { check, checkId: pair.checkId });
    }
    return store(id!, { model: selected.id, dailyCents, check }, draft?.genius?.toString() ?? await prior("genius"), router);
  }
  return { read, act, dispose: clear };
}

export type CommunityTrivia = Awaited<ReturnType<typeof openCommunityTrivia>>;
