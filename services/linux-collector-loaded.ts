// Fixed positions preserve the exact texts, including whitespace. Only this
// wire value crosses the private service boundary. It is never admission.
const hex = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const encoder = new TextEncoder();
function json(text: unknown) {
  if (typeof text === "string" && text.length <= 2 ** 20 && encoder.encode(text).length <= 2 ** 20 &&
      !/[\uD800-\uDFFF]/u.test(text)) {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) return text;
  }
  throw Error("collector_loaded_invalid");
}

export function loadedTexts(input: {
  original?: string; upgrade: string | null; deployment?: string; activation?: string; recognition?: string;
  practiceProfile: string | null; danceExpiry: string | null; practiceActivationDigest: string | null;
}) {
  const { original, upgrade, deployment, activation, recognition, practiceProfile, danceExpiry, practiceActivationDigest } = input;
  if (practiceProfile === null ? practiceActivationDigest !== null || danceExpiry !== null :
      !hex(practiceActivationDigest) || (danceExpiry !== null && (typeof danceExpiry !== "string" ||
        !/^[1-9][0-9]{0,15}$/.test(danceExpiry) || !Number.isSafeInteger(Number(danceExpiry)))))
    throw Error("collector_loaded_invalid");
  return [json(original), upgrade === null ? null : json(upgrade), json(deployment), json(activation), json(recognition),
    practiceProfile === null ? null : json(practiceProfile), danceExpiry, practiceActivationDigest] as const;
}

// Reselection can start with a later original. Only an authenticated upgrade
// advances the active generation beyond that installation's original.
export async function loadedProof(bootId: string, originalGeneration: number, generation: number,
  texts: ReturnType<typeof loadedTexts>) {
  if (!hex(bootId) || !Number.isSafeInteger(originalGeneration) || originalGeneration < 1 ||
      !Number.isSafeInteger(generation) || (texts[1] === null ? generation !== originalGeneration : generation <= originalGeneration))
    throw Error("collector_loaded_invalid");
  const bytes = encoder.encode(JSON.stringify(["pirate.linux-collector-loaded/1", bootId, generation, ...texts]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return JSON.stringify({ bootId, digest: Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") });
}

export function loadedQuery(request: Request) {
  const url = new URL(request.url);
  if (request.method !== "GET" || request.body || url.href !== url.origin + "/loaded") return false;
  for (const [key] of request.headers) {
    if (!["host", "connection", "accept-encoding"].includes(key)) return false;
  }
  return true;
}
