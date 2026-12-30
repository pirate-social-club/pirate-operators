import { parseTldLabel } from "../packages/community-names/name-label.ts";
import { readOperatorTlds, type OperatorTldReadOptions } from "../packages/community-names/operator-tld-read.ts";
import { V4RegistryError } from "../packages/community-names/v4-codec.ts";

export interface OperatorNamesReadApiOptions extends OperatorTldReadOptions {
  authenticate(request: Request): Promise<"operator" | "unauthenticated" | "forbidden">;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, (_, item) => typeof item === "bigint" ? item.toString() : item), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(status === 405 ? { allow: "GET" } : {}),
    },
  });
}

/** Intentionally unmounted. The host supplies operator authorization and read-only provider ports. */
export async function operatorNamesReadApi(request: Request, options: OperatorNamesReadApiOptions): Promise<Response | null> {
  const match = /^\/api\/pirate-names\/operator\/tlds(?:\/([^/]+)(\/records)?)?$/.exec(new URL(request.url).pathname);
  if (!match) return null;
  try {
    const auth = await options.authenticate(request);
    if (auth === "unauthenticated") return json({ error: "unauthenticated" }, 401);
    if (auth !== "operator") return json({ error: "forbidden" }, 403);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    let tld: string | undefined;
    if (match[1]) {
      let segment: string;
      try {
        segment = decodeURIComponent(match[1]);
      } catch {
        return json({ error: "invalid_tld" }, 400);
      }
      const parsed = segment.includes("/") ? null : parseTldLabel(segment);
      if (!parsed) return json({ error: "invalid_tld" }, 400);
      tld = parsed;
    }
    const tlds = await readOperatorTlds(options, tld, !!match[2]);
    if (!tld) return json({ tlds });
    return tlds.length ? json(tlds[0]) : json({ error: "tld_not_found" }, 404);
  } catch (error) {
    const mismatch = error instanceof V4RegistryError && error.code === "indexer_scope_mismatch";
    return json({ error: mismatch ? "indexer_scope_mismatch" : "operator_read_unavailable" }, 503);
  }
}
