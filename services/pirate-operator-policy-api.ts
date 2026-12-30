import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { observeLiveNameSafeAndLatestV5, resolveWinningSelectedHandleV5, type LiveTokenAgreementV5 } from "../packages/community-names/holdings-indexer.ts";
import { parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { readOperatorOverrides } from "../packages/community-names/operator-policy-index.ts";
import {
  enrollment, policyScope, readOperatorPolicy, stillEnrolled, withClaims, type PolicyOptions,
} from "../packages/community-names/operator-policy-read.ts";
import { sharedNamespaceIdFor, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import type { OperatorNamesReadApiOptions } from "./pirate-operator-names-read-api.ts";

export interface OperatorPolicyOptions extends PolicyOptions {
  authenticate: OperatorNamesReadApiOptions["authenticate"];
  isWalletLinked(subjectId: string, wallet: Address): Promise<boolean>;
}

function json(value: unknown, status = 200, allow?: string) {
  return new Response(JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item), {
    status, headers: {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff", ...(allow ? { allow } : {}),
    },
  });
}

async function giftQuery(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      Number(request.headers.get("content-length")) > 1024 || !request.body) return null;
  const reader = request.body.getReader();
  try {
    const bytes = new Uint8Array(1024);
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.length;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    return typeof body?.query === "string" && Object.keys(body).length === 1 ? body.query.trim() : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function selections(options: OperatorPolicyOptions, wallet: Address) {
  return withClaims(options, db => db.listTlds().flatMap(row => {
    const handles = db.listSelectedHandlesForTld(row.tld, options.communityId);
    // Scope discovery to the pasted wallet. The resolver needs the entire
    // ordered list of competing choices for each candidate name.
    const groups = Map.groupBy(handles, handle => handle.label);
    return [...groups].filter(([, choices]) => choices.some(h => getAddress(h.chosenWallet) === wallet))
      .map(([label, choices]) => ({
        tld: row.tld, namespaceId: row.namespaceId, enrollmentEpoch: row.enrollmentEpoch, label, choices,
      }));
  }));
}

async function caption(options: OperatorPolicyOptions, wallet: Address) {
  const names = selections(options, wallet);
  if (typeof options.isWalletLinked !== "function") return null;
  let candidate: { tld: string; label: string; displayName: string; live: LiveTokenAgreementV5 } | undefined;
  for (const { tld, namespaceId, label, choices } of names) {
    const parsed = parseNameLabel(label);
    if (parsed?.ascii !== label || namespaceId !== sharedNamespaceIdFor(tld)) return null;
    const live = await observeLiveNameSafeAndLatestV5(options.sourceOptions, tld, label);
    if (live.disagreement) return null;
    if (!live.active || !live.holder || getAddress(live.holder) !== wallet) continue;
    const winner = await resolveWinningSelectedHandleV5(choices, live, options.isWalletLinked);
    if (!winner) continue;
    if (candidate || winner.tld !== tld || winner.generation !== String(live.generation)) return null;
    candidate = { tld, label, live, displayName: parsed.display + "." + (parseNameLabel(tld)?.display ?? tld) };
  }
  if (!candidate) return null;
  const { tld, label, live } = candidate;
  const current = await observeLiveNameSafeAndLatestV5(options.sourceOptions, tld, label);
  if (current.disagreement || !current.active || !current.holder || getAddress(current.holder) !== wallet ||
      current.tokenId !== live.tokenId || current.generation !== live.generation || current.recordVersion !== live.recordVersion) return null;
  // The final local read includes active enrollment, epoch and competing choices.
  return JSON.stringify(names) === JSON.stringify(selections(options, wallet)) ? candidate.displayName : null;
}

async function giftRecipient(options: OperatorPolicyOptions, query: string) {
  if (!query) return { status: "not_found" };
  if (isAddress(query)) {
    if (query === zeroAddress) return { status: "invalid" };
    const wallet = getAddress(query);
    try {
      return { status: "found", wallet, displayName: await caption(options, wallet) };
    } catch (error) {
      if (error instanceof V4RegistryError && error.code === "indexer_scope_mismatch") throw error;
      return { status: "found", wallet, displayName: null };
    }
  }
  const parts = query.split(".");
  const label = parseNameLabel(parts[0]);
  const tld = parts.length === 2 && parseTldLabel(parts[1]);
  if (!label || !tld) return { status: "invalid" };
  const row = enrollment(options, tld);
  if (!row || row.retired) return { status: "not_found" };
  const live = await observeLiveNameSafeAndLatestV5(options.sourceOptions, tld, label.ascii);
  if (live.disagreement || !stillEnrolled(options, row)) return { status: "unsettled" };
  if (!live.active || !live.holder) return { status: "not_found" };
  return { status: "found", wallet: live.holder, displayName: label.display + "." + (parseNameLabel(tld)?.display ?? tld) };
}

/** Unmounted. Only the host selects the verified source, stores, entrance and wallet-link reader. */
export async function operatorPolicyApi(request: Request, options: OperatorPolicyOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const match = /^\/api\/pirate-names\/operator\/(?:tlds\/([^/]+)\/(policy|overrides)|gift-recipient)$/.exec(url.pathname);
  if (!match) return null;
  const method = match[1] ? "GET" : "POST";
  try {
    const auth = await options.authenticate(request);
    if (auth === "unauthenticated") return json({ error: "unauthenticated" }, 401);
    if (auth !== "operator") return json({ error: "forbidden" }, 403);
    if (request.method !== method) return json({ error: "method_not_allowed" }, 405, method);
    policyScope(options);
    if (method === "POST") {
      const query = await giftQuery(request);
      if (query === null || url.search) return json({ status: "invalid" }, 400);
      try {
        return json(await giftRecipient(options, query));
      } catch (error) {
        if (error instanceof V4RegistryError && error.code === "indexer_scope_mismatch") throw error;
        return json({ status: "unavailable" });
      }
    }
    let segment: string;
    try {
      segment = decodeURIComponent(match[1]);
    } catch {
      return json({ error: "invalid_tld" }, 400);
    }
    const tld = !segment.includes("/") && parseTldLabel(segment);
    if (!tld) return json({ error: "invalid_tld" }, 400);
    const row = enrollment(options, tld);
    if (!row) return json({ error: "tld_not_found" }, 404);
    const result = match[2] === "policy" ? await readOperatorPolicy(options, row)
      : await readOperatorOverrides(options, row, url.searchParams);
    if (!stillEnrolled(options, row)) return json({ error: "snapshot_changed" }, 409);
    return json(result);
  } catch (error) {
    if (error instanceof V4RegistryError) {
      if (error.code === "indexer_scope_mismatch" || error.code === "invalid_config") {
        return json({ error: error.code }, 503);
      }
      if (error.code === "snapshot_changed") return json({ error: error.code }, 409);
      if (["invalid_limit", "invalid_cursor"].includes(error.code)) return json({ error: error.code }, 400);
    }
    return json({ error: "operator_read_unavailable" }, 503);
  }
}
