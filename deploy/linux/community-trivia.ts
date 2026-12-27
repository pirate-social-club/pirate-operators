import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exact, insist, text } from "../../packages/community/common.ts";
import {
  creditProblem, preferenceError, routerCredit, type RouterCheck, type TriviaPreferences,
} from "../../packages/community/trivia-settings.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { checkGenius, type GeniusTransport } from "./genius-trivia.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { waitForKeyService, type createManagedKeyClient } from "./managed-key-channel.ts";
import { checkRouter } from "./trivia-router.ts";
import { replacePrivateFile } from "./web2-paired-page.ts";

export interface TriviaCustody {
  channel: Pick<Awaited<ReturnType<typeof createManagedKeyClient>>, "withKey">;
  keyRef: "community-trivia";
  keyGeneration: number;
}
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

interface Sealed { iv: string; tag: string; ciphertext: string }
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
function secret(value: unknown) {
  const valueText = text(value, 1024);
  insist(/^[A-Za-z0-9._~+/-]+=*$/.test(valueText), "trivia_key_invalid");
  return valueText;
}

// Only the paired setup can use this service. There is no Worker binding,
// generation endpoint, activation flag, or interface for reading either key.
export async function openCommunityTrivia(input: TriviaCustody & {
  root: string; lease: OperationLease; installationId: string; send?: GeniusTransport; now?: () => number;
}) {
  const { root, lease, installationId, channel, keyRef, keyGeneration } = input;
  insist(lease.installationId === installationId && keyRef === "community-trivia" &&
    Number.isSafeInteger(keyGeneration) && keyGeneration > 0, "trivia_custody_required", 503);
  await lease.assertHeld();
  await privateDirectory(root);
  const directory = join(root, "community-trivia"), name = "connection.json";
  await mkdir(directory, { mode: 0o700, recursive: true });
  await privateDirectory(directory);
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
  function aad(purpose: string, generation: number) {
    return Buffer.from(JSON.stringify(["trivia/1", installationId, keyRef, keyGeneration, purpose, generation]));
  }
  function seal(key: Uint8Array, purpose: string, generation: number, value: string): Sealed {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(purpose, generation));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return { iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url") };
  }
  function unseal(key: Uint8Array, purpose: string, generation: number, sealed: Sealed) {
    const iv = Buffer.from(sealed.iv, "base64url"), tag = Buffer.from(sealed.tag, "base64url");
    insist(iv.length === 12 && tag.length === 16, "trivia_record_invalid", 503);
    const cipher = createDecipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(purpose, generation));
    cipher.setAuthTag(tag);
    const bytes = Buffer.concat([cipher.update(Buffer.from(sealed.ciphertext, "base64url")), cipher.final()]);
    try { return bytes.toString("utf8"); } finally { bytes.fill(0); }
  }
  async function withKey<T>(use: (key: Uint8Array) => Promise<T>, wait = true) {
    let acquired = false;
    return waitForKeyService(() => channel.withKey(keyRef, keyGeneration, key => {
      acquired = true;
      return use(key);
    }), () => acquired, () => wait);
  }
  async function load(wait = true): Promise<Connection> {
    await lease.assertHeld();
    await privateDirectory(directory);
    let record: Sealed & { generation: number };
    try {
      record = await readPrivateJSON(join(directory, name), 16_384);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await withKey(async () => undefined, wait);
      return { view: { generation: 0, requestId: null, saved: null }, genius: null, router: null };
    }
    insist(Number.isSafeInteger(record.generation) && record.generation > 0, "trivia_record_invalid", 503);
    return withKey(async key => {
      const connection: Connection = JSON.parse(unseal(key, "connection", record.generation, record));
      insist(connection.view.generation === record.generation, "trivia_record_invalid", 503);
      return connection;
    }, wait);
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
      await replacePrivateFile(directory, name, JSON.stringify(record));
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
