// Disabled. Only a trusted registrar selection for this exact primary may
// supply HostedRuntime.readInstallation. Never infer Handshake from a suffix.
import {
  authenticate, checkChallenge, lifetimeMs, observationLimit, peerResponse, newExchangeId, remaining, requireValid,
  verifierKeys, verifyTag, isVerifierReason, VerifierFailure, type VerifierKeys,
} from "../packages/community/hns-verifier-exchange.ts";

export { observedPeer } from "../packages/community/hns-verifier-exchange.ts";

type Selection = { kind: "web2" } | (VerifierKeys & {
  kind: "hns-primary";
  origin: string;
  endpoint: string;
});

async function answerBytes(response: Response) {
  requireValid(response.body);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(128 * 1024 + observationLimit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      requireValid(length + value.length <= bytes.length);
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    await reader.cancel();
  }
}

export function installationTransport(selection: Selection, direct: typeof fetch = fetch): typeof fetch {
  if (selection.kind === "web2") return direct;
  return hnsTransport(selection, (url, init) => fetch(url, init));
}

type Binding = { fetch(url: string, init: RequestInit): Promise<Response> };
type Route = Extract<Selection, { kind: "hns-primary" }> & { binding?: Binding };

// The trusted table predates enrollment. Only an unlisted origin uses
// ordinary HTTPS. A private binding selects transport, never authority.
export function registrarInstallationTransport(routes: readonly Route[], direct: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    try {
      requireValid(typeof input === "string");
      const { origin, protocol } = new URL(input);
      requireValid(protocol === "https:");
      checkChallenge(input, origin);
      // Include noncanonical spellings of this origin in the conflict
      // check so they cannot silently turn a listed site into a direct read.
      const matches = routes.filter(row => new URL(row.origin).origin === origin);
      if (matches.length) {
        const route = matches[0]!;
        requireValid(matches.length === 1 && route.origin === origin);
        const binding = route.binding;
        requireValid(binding && typeof binding.fetch === "function");
        return await hnsTransport(route, (url, options) => binding.fetch(url, options))(input, init);
      }
    } catch (error) {
      if (error instanceof VerifierFailure) throw error;
      throw new VerifierFailure();
    }
    return direct(input, init);
  };
}

function hnsTransport(selection: Extract<Selection, { kind: "hns-primary" }>, send: Binding["fetch"]): typeof fetch {
  const { endpoint, origin } = selection;
  const target = new URL(endpoint), site = new URL(origin);
  requireValid(selection.kind === "hns-primary" && target.protocol === "https:" &&
    endpoint === target.origin + "/check" && target.hostname !== site.hostname &&
    site.protocol === "https:" && origin === "https://" + site.hostname);
  const keys = verifierKeys(selection);

  return async (url, init) => {
    checkChallenge(url, origin);
    requireValid(init?.method === "GET" && !init.body && init.signal &&
      init.redirect === "manual" && init.cache === "no-store");
    const issuedAt = Date.now();
    const signal = AbortSignal.any([init.signal, AbortSignal.timeout(lifetimeMs)]);
    // Each attempt gets a separate exchange even if a caller repeats its URL.
    const body = new TextEncoder().encode(JSON.stringify({ url, issuedAt, id: newExchangeId() }));
    const tag = await authenticate(keys.request, body);
    signal.throwIfAborted();
    remaining(issuedAt);
    const response = await send(endpoint, {
      method: "POST", redirect: "manual", signal, body,
      headers: { "content-type": "application/json", "cache-control": "no-store", "x-pirate-request": tag },
    });
    if (response.status !== 200 || response.headers.get("content-type") !== "application/json" ||
        response.headers.get("cache-control") !== "no-store" ||
        (response.headers.has("age") && response.headers.get("age") !== "0")) {
      await response.body?.cancel();
      const reason = response.headers.get("x-pirate-verifier");
      throw new VerifierFailure(response.status === 503 && isVerifierReason(reason) ? reason : undefined);
    }
    const bytes = await answerBytes(response);
    await verifyTag(keys.answer, response.headers.get("x-pirate-answer"), bytes, tag);
    signal.throwIfAborted();
    remaining(issuedAt);
    const end = bytes.indexOf(10);
    requireValid(end > 0 && end < observationLimit && bytes.length - end - 1 <= 128 * 1024);
    const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    const { ipv4, ipv6, spkiSha256 } = JSON.parse(line).observed;
    const observed = { ipv4, ipv6, spkiSha256 };
    requireValid(line === JSON.stringify({ observed }) && typeof ipv4 === "string" &&
      /^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ipv4) && new URL("https://" + ipv4).hostname === ipv4 &&
      (ipv6 === null || typeof ipv6 === "string" && new URL("https://[" + ipv6 + "]").hostname === "[" + ipv6 + "]") &&
      typeof spkiSha256 === "string" && /^[a-f0-9]{64}$/.test(spkiSha256));
    return peerResponse(new Response(bytes.subarray(end + 1), {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    }), observed);
  };
}
