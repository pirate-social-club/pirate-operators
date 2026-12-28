// OpenRouter, for the owner's own key. No request leaves without a transport that
// the installation passes in, and only complete() costs anything.
import { englishMaxCents, type completionRequest } from "../../services/song-trivia-prompts.ts";
import { readBoundedStream } from "../../packages/community/ipfs.ts";
import { object } from "../../packages/community/common.ts";
import { requireJob, TriviaFault } from "../../services/song-trivia-machine.ts";
import type { RouterCheck, TriviaModel } from "../../packages/community/trivia-settings.ts";

// Preserve the old Wizard fixture's reference quote across upgrades. This
// historical token sample never prices a generation request or an update.
function setupSampleCents(input: number, output: number) {
  return Math.ceil((49_152 * input + 7_994 * output) / 10_000_000);
}

// Only routes tested with the writer and solver. Never render vendor supplied
// names or account labels, and never switch a saved model automatically.
const candidates = [
  { id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra low", route: "openai", recommended: true },
  { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214 (experimental)", route: "deepinfra/fp8", recommended: false },
  { id: "mistralai/mistral-5-flash", name: "Mistral 5 Flash (experimental)", route: "mistral/zdr", recommended: false },
];
export const completionTime = 60_000;
const parameters = ["structured_outputs", "max_tokens", "reasoning", "response_format"];
export type Transport = (request: Request) => Promise<Response>;
/** Integer nano-USD for each token. */
export interface Rates { input: number; output: number }
type Path = "key" | "credits" | "models/user" | "endpoints/zdr";
class Rejected extends Error {}

function amount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e9) throw Error();
  return value;
}

function cents(value: number, total = value) {
  const scaled = Math.max(0, value) * 100;
  // Correct binary rounding just below an exact cent without rounding up
  // an actual fractional credit.
  return Math.floor(scaled + Math.min(1e-9, 2 * Number.EPSILON * Math.max(0, total) * 100));
}

function nanoUsd(value: unknown) {
  if (value === 0) return 0;
  if (typeof value !== "string" || !/^(?:0|1)(?:\.\d{1,9})?$/.test(value)) return null;
  const [whole, decimal = ""] = value.split(".");
  return Number(whole) * 1e9 + Number(decimal.padEnd(9, "0"));
}

function eligible(catalog: unknown, providers: unknown, now: number) {
  if (!Array.isArray(catalog) || !Array.isArray(providers)) throw Error();
  const models: (TriviaModel & { rates: Rates })[] = [];
  for (const { id, name, route, recommended } of candidates) {
    const entry = catalog.find(row => row?.id === id);
    if (!Number.isSafeInteger(entry?.created) || entry.created <= 0 || entry.created * 1000 > now) continue;
    const recent = now - entry.created * 1000 < 30 * 86_400_000;
    // Age affects recommendations only. A release date never revokes a connection.
    const matched = providers.filter(row => row?.model_id === id && row.tag === route);
    const endpoint = matched[0];
    if (matched.length !== 1 || endpoint.status !== 0 || endpoint.safety_retention === true ||
        !Array.isArray(endpoint.supported_parameters) ||
        !parameters.every(param => endpoint.supported_parameters.includes(param))) continue;
    const p = endpoint.pricing;
    const input = nanoUsd(p?.prompt), output = nanoUsd(p?.completion);
    if (!input || !output || nanoUsd(p.request ?? "0") !== 0 || nanoUsd(p.internal_reasoning ?? "0") !== 0) continue;
    models.push({ id, name, rates: { input, output }, recommended: recommended && recent, maxCents: setupSampleCents(input, output),
      questionCents: englishMaxCents(input, output, { maxQuestions: 1, maxCalls: 2 }) });
  }
  return models;
}

function amounts(key: Record<string, unknown>) {
  const limited = key.limit !== null;
  if (limited ? amount(key.limit) < 0 || amount(key.limit_remaining) > amount(key.limit) : key.limit_remaining !== null) throw Error();
  return limited ? cents(amount(key.limit_remaining)) : null;
}

/** Everything this key ever cost, in nano-USD. It is the only trace of a call whose
 * answer was lost, because a single call can be looked up only by an id in its answer. */
export async function routerUsage(token: string, send: Transport): Promise<number | null> {
  try {
    const response = await send(new Request("https://openrouter.ai/api/v1/key", {
      redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: "Bearer " + token, accept: "application/json" },
    }));
    if (response.status !== 200 || !response.body) { await response.body?.cancel(); return null; }
    const bytes = await readBoundedStream(response.body, 65_536);
    const total = Math.round(amount(object(object(JSON.parse(new TextDecoder().decode(bytes))).data).usage) * 1e9);
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  } catch { return null; }
}

/** One paid call. It is sent once. Anything but a complete answer is a lost one. */
export async function routerComplete(token: string, send: Transport, rates: Rates,
  { stage: _, model, ...request }: ReturnType<typeof completionRequest> & { model: string }) {
  const route = candidates.find(row => row.id === model)?.route;
  requireJob(route, "denied");
  const response = await send(new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(completionTime),
    headers: { authorization: "Bearer " + token, accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      ...request, model, stream: false, reasoning: { effort: "low" },
      // The checked host at no more than the checked price, or nothing. In USD per million tokens.
      provider: { only: [route], allow_fallbacks: false, require_parameters: true, data_collection: "deny", zdr: true,
        max_price: { prompt: rates.input / 1000, completion: rates.output / 1000, request: 0 } },
    }),
  }));
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new TriviaFault("provider");
  }
  const bytes = await readBoundedStream(response.body, 200_000);
  const data = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  requireJob(Array.isArray(data.choices) && data.choices.length === 1 && !data.error, "provider");
  const choice = object(data.choices[0]), content = object(choice.message).content;
  requireJob(!choice.error && choice.finish_reason === "stop" && typeof content === "string", "provider");
  return JSON.parse(content) as unknown;
}

export async function checkRouter(token: string, send: Transport, now: number,
): Promise<RouterCheck & { rates: Record<string, Rates> } | "offline" | "rejected"> {
  const signal = AbortSignal.timeout(20_000);
  async function get(path: Path): Promise<unknown> {
    const response = await send(new Request("https://openrouter.ai/api/v1/" + path, {
      method: "GET", redirect: "error", signal, headers: { authorization: "Bearer " + token, accept: "application/json" },
    }));
    if (response.status !== 200 || !response.body || response.redirected) {
      await response.body?.cancel();
      if (response.status === 403 && path === "credits") return null;
      if (response.status === 401 || response.status === 403) throw new Rejected();
      throw Error();
    }
    const bytes = await readBoundedStream(response.body, path === "key" || path === "credits" ? 65_536 : 8_000_000);
    const data = object(JSON.parse(new TextDecoder().decode(bytes))).data;
    if (data == null) throw Error();
    return data;
  }
  try {
    const key = object(await get("key"));
    if (key.is_management_key !== false || key.is_provisioning_key !== false) return "rejected";
    const allowanceCents = amounts(key);
    const balance = await get("credits");
    let balanceCents: number | null = null;
    if (balance !== null) {
      const credit = object(balance);
      const total = amount(credit.total_credits), used = amount(credit.total_usage);
      if (total < 0 || used < 0) throw Error();
      balanceCents = cents(total - used, total);
    }
    const found = eligible(await get("models/user"), await get("endpoints/zdr"), now);
    return { allowanceCents, balanceCents, models: found.map(({ rates: _, ...model }) => model),
      rates: Object.fromEntries(found.map(({ id, rates }) => [id, rates])) };
  } catch (error) {
    return error instanceof Rejected ? "rejected" : "offline";
  }
}
