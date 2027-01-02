import type { SharedVerifier } from "../registration.ts";
import type { SharedVerifierBinding } from "../worker.ts";
import { MAX_REQUEST_BYTES, refuse, VerifierRefusal } from "./safety.ts";

export interface PrivateVerifierBindingOptions {
  readonly endpoint: string;
  readonly verifier: Pick<SharedVerifier, "exchange">;
}

export interface PrivateVerifierBinding extends SharedVerifierBinding {
  readonly endpoint: string;
  handle(request: Request): Promise<Response>;
}

function parsePrivateEndpoint(endpoint: unknown): string {
  refuse(typeof endpoint === "string" && endpoint.length > 0 && endpoint.length <= 300, 500, "verifier_endpoint_invalid");
  let target: URL;
  try {
    target = new URL(endpoint);
  } catch {
    throw new VerifierRefusal(500, "verifier_endpoint_invalid");
  }
  const validHost =
    target.hostname.length <= 253 &&
    !/^[0-9.]+$/.test(target.hostname) &&
    target.hostname.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  refuse(
    target.protocol === "https:" &&
      !target.username &&
      !target.password &&
      !target.search &&
      !target.hash &&
      endpoint === target.origin + target.pathname &&
      target.pathname.startsWith("/") &&
      validHost,
    500,
    "verifier_endpoint_invalid",
  );
  return endpoint;
}

async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new VerifierRefusal(400, "request_body_size_invalid");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function refusalResponse(error: unknown): Response {
  const status = error instanceof VerifierRefusal ? error.status : 503;
  const reason = error instanceof VerifierRefusal ? error.reason : "hns_verifier_unavailable";
  return new Response(null, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-pirate-verifier": reason,
    },
  });
}

/** Minimal private service-binding adapter around createInstallationVerifier.
 * Accepts only a single canonical HTTPS endpoint, converts bound calls through
 * genuine Request/Response objects, bounds body reads, and fails closed without
 * leaking internal details. */
export function createPrivateVerifierBinding(options: PrivateVerifierBindingOptions): PrivateVerifierBinding {
  refuse(options && typeof options === "object", 500, "verifier_binding_invalid");
  const endpoint = parsePrivateEndpoint(options.endpoint);
  refuse(
    options.verifier && typeof options.verifier === "object" && typeof options.verifier.exchange === "function",
    500,
    "verifier_exchange_required",
  );
  const exchange = options.verifier.exchange.bind(options.verifier);

  async function handle(request: Request): Promise<Response> {
    try {
      refuse(request instanceof Request, 400, "request_invalid");
      refuse(request.url === endpoint, 404, "verifier_endpoint_mismatch");
      refuse(
        request.method === "POST" && request.redirect === "manual" && request.cache === "no-store",
        400,
        "request_method_invalid",
      );
      refuse(request.signal instanceof AbortSignal, 400, "request_signal_missing");
      request.signal.throwIfAborted();

      const body = await readBoundedRequestBody(request, MAX_REQUEST_BYTES);
      request.signal.throwIfAborted();

      const response = await exchange({
        method: request.method,
        redirect: request.redirect,
        cache: request.cache,
        signal: request.signal,
        headers: new Headers(request.headers),
        body,
      });
      refuse(response instanceof Response, 503, "hns_verifier_unavailable");
      return response;
    } catch (error) {
      return refusalResponse(error);
    }
  }

  return {
    endpoint,
    handle,
    async fetch(url: string, init: RequestInit): Promise<Response> {
      let request: Request;
      try {
        request = new Request(url, init);
      } catch {
        return refusalResponse(new VerifierRefusal(400, "request_invalid"));
      }
      return handle(request);
    },
  };
}
