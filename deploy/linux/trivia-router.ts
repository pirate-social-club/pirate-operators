import { englishMaxCents } from "../../services/song-trivia-prompts.ts";
import { readBoundedStream } from "../../packages/community/ipfs.ts";
import { object } from "../../packages/community/common.ts";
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
const parameters = ["structured_outputs", "max_tokens", "reasoning", "response_format"];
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
  const models: TriviaModel[] = [];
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
    models.push({ id, name, recommended: recommended && recent, maxCents: setupSampleCents(input, output),
      questionCents: englishMaxCents(input, output, { maxQuestions: 1, maxCalls: 2 }) });
  }
  return models;
}

export async function checkRouter(
  token: string, send: (request: Request) => Promise<Response>, now: number,
): Promise<RouterCheck | "offline" | "rejected"> {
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
    const limited = key.limit !== null;
    if (limited ? amount(key.limit) < 0 || amount(key.limit_remaining) > amount(key.limit) : key.limit_remaining !== null) throw Error();
    const allowanceCents = limited ? cents(amount(key.limit_remaining)) : null;
    const balance = await get("credits");
    let balanceCents: number | null = null;
    if (balance !== null) {
      const credit = object(balance);
      const total = amount(credit.total_credits), used = amount(credit.total_usage);
      if (total < 0 || used < 0) throw Error();
      balanceCents = cents(total - used, total);
    }
    const models = eligible(await get("models/user"), await get("endpoints/zdr"), now);
    return { allowanceCents, balanceCents, models };
  } catch (error) {
    return error instanceof Rejected ? "rejected" : "offline";
  }
}
