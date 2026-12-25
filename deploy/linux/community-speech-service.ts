import { SPEECH_UNSENT_HEADER } from "../../packages/alignment/speech-proxy.ts";
import { insist } from "../../packages/community/common.ts";
import {
  elevenLabsKeyProblem,
  readElevenLabsRefusal,
} from "../../packages/speech/elevenlabs-refusal.ts";
import { setTimeout as pause } from "node:timers/promises";
import { keyServiceAway, waitForKeyService } from "./managed-key-channel.ts";
import type {
  CommunitySpeechCredential,
  SpeechProbeTransport,
} from "./community-speech-credential.ts";

export const DEFAULT_ELEVENLABS_UPSTREAM_ORIGIN = "https://api.elevenlabs.io";

const ALLOWED_SPEECH_PATHS = new Set([
  "/v1/speech-to-text",
  "/v1/forced-alignment",
  "/v1/single-use-token/realtime_scribe",
]);

/** The callers in the site give up after 20 seconds and then no longer know
 * whether their recording was sent. So nothing is sent for the first time later
 * than this, for example after a key service that was slow to answer. */
const SEND_WITHIN_MS = 15_000;

/** Connection failures that end before any byte of the request is sent. */
const UNSENT_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const neverSent = (error: unknown) => {
  const cause = error instanceof Error ? (error.cause ?? error) : undefined;
  return UNSENT_CODES.has(String((cause as { code?: unknown })?.code));
};

/** How long a speech refusal stays reported without a later success. */
export const SPEECH_REFUSAL_RECENT_MS = 24 * 60 * 60_000;

export interface CommunitySpeechServiceInputs {
  vault: Pick<CommunitySpeechCredential, "useApiKey">;
  upstreamOrigin?: string;
  send?: SpeechProbeTransport;
  now?: () => number;
}

/** Private host-side speech proxy bound over a mode-0600 Unix domain socket.
 *
 * The Worker sends allowlisted ElevenLabs requests with no API key. This
 * service resolves the encrypted credential via vault.useApiKey on the host,
 * attaches xi-api-key only to the outbound provider request, and forwards the
 * upstream response without ever leaking the key back to the Worker. */
export function communitySpeechService(input: CommunitySpeechServiceInputs) {
  const upstreamOrigin = (
    input.upstreamOrigin ?? DEFAULT_ELEVENLABS_UPSTREAM_ORIGIN
  ).replace(/\/$/, "");
  const send: SpeechProbeTransport =
    input.send ?? ((request) => fetch(request, { redirect: "manual" }));
  const now = input.now ?? (() => Date.now());
  // Last refusal and last success in this process, so the owner hears of a
  // refused key, credit or limit without sending any paid probe.
  let seq = 0;
  let lastRefusal: { since: number; at: number; seq: number } | undefined;
  let lastSuccess: { at: number; seq: number } | undefined;
  const refusedSince = (at: number) =>
    lastRefusal !== undefined &&
    lastRefusal.seq > (lastSuccess?.seq ?? 0) &&
    at - lastRefusal.at <= SPEECH_REFUSAL_RECENT_MS
      ? lastRefusal.since
      : null;
  // Callers such as the Telegram bot send one recording after the other. Once
  // one has waited in vain, the next ones do not wait until the key service
  // answers again; this asks it every second.
  let away = false;
  const watchKeyService = async () => {
    away = true;
    while (away) {
      await pause(1_000, undefined, { ref: false });
      away = await input.vault.useApiKey(async () => false).catch(keyServiceAway);
    }
  };

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/status" && !url.search) {
      const since = refusedSince(now());
      return Response.json(since !== null ? { refusedAt: since } : {}, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (request.method === "POST" && url.pathname === "/ready") {
      // Whether a request could be sent now. Nothing reaches the provider.
      const ready = await input.vault
        .useApiKey(async (apiKey) => apiKey.length > 0)
        .catch(() => false);
      return Response.json(
        ready ? { ready: true } : { error: "speech_credential_unavailable" },
        {
          status: ready ? 200 : 503,
          headers: { "cache-control": "no-store" },
        },
      );
    }
    if (request.method !== "POST" || !ALLOWED_SPEECH_PATHS.has(url.pathname)) {
      return Response.json(
        { error: "not_found" },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    const allowedSearch =
      url.pathname === "/v1/speech-to-text"
        ? url.search === "" || url.search === "?enable_logging=true"
        : url.search === "";
    if (!allowedSearch) {
      return Response.json(
        { error: "not_found" },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }

    const bodyBytes = new Uint8Array(await request.arrayBuffer());
    const contentType = request.headers.get("content-type");
    const accept = request.headers.get("accept");

    let sending = false;
    const received = performance.now();
    try {
      const upstream = await waitForKeyService(() => input.vault.useApiKey(async (apiKey) => {
        insist(
          apiKey.length > 0 && performance.now() - received < SEND_WITHIN_MS,
          "speech_credential_unavailable",
          503,
        );
        const headers = new Headers();
        headers.set("xi-api-key", apiKey);
        if (contentType) headers.set("content-type", contentType);
        if (accept) headers.set("accept", accept);
        const target = `${upstreamOrigin}${url.pathname}${url.search}`;
        sending = true;
        return send(
          new Request(target, {
            method: "POST",
            headers,
            body: bodyBytes.byteLength > 0 ? bodyBytes : undefined,
            redirect: "manual",
          }),
        );
      }), () => sending, () => !away);
      const responseBytes = new Uint8Array(await upstream.arrayBuffer());
      if (upstream.ok) {
        lastSuccess = { at: now(), seq: ++seq };
      } else if (
        upstream.status === 401 ||
        upstream.status === 402 ||
        upstream.status === 403 ||
        upstream.status === 429 ||
        (upstream.status === 400 &&
          elevenLabsKeyProblem(
            await readElevenLabsRefusal(
              new Response(responseBytes, { status: upstream.status }),
            ),
          ) !== undefined)
      ) {
        const at = now();
        lastRefusal = { since: refusedSince(at) ?? at, at, seq: ++seq };
      }
      const replyHeaders = new Headers({ "cache-control": "no-store" });
      const replyType = upstream.headers.get("content-type");
      if (replyType) replyHeaders.set("content-type", replyType);
      return new Response(responseBytes, {
        status: upstream.status,
        headers: replyHeaders,
      });
    } catch (error) {
      if (!sending && !away && keyServiceAway(error)) void watchKeyService();
      // speech_proxy_unavailable means the provider may have the request. The
      // other two mean it certainly does not, so a caller may send again.
      const unsent = !sending || neverSent(error);
      return Response.json(
        {
          error: !sending
            ? "speech_credential_unavailable"
            : unsent
              ? "speech_provider_unreachable"
              : "speech_proxy_unavailable",
        },
        {
          status: 503,
          headers: {
            "cache-control": "no-store",
            ...(unsent ? { [SPEECH_UNSENT_HEADER]: "true" } : {}),
          },
        },
      );
    }
  };
}
