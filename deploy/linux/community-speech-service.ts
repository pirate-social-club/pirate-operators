import { SPEECH_UNSENT_HEADER } from "../../packages/alignment/speech-proxy.ts";
import { insist } from "../../packages/community/common.ts";
import {
  elevenLabsKeyProblem,
  readElevenLabsRefusal,
  type ElevenLabsRefusal,
} from "../../packages/speech/elevenlabs-refusal.ts";
import { setTimeout as pause } from "node:timers/promises";
import { keyServiceAway, waitForKeyService } from "./managed-key-channel.ts";
import type {
  CommunitySpeechCredential,
  SpeechProbeTransport,
} from "./community-speech-credential.ts";

export const DEFAULT_ELEVENLABS_UPSTREAM_ORIGIN = "https://api.elevenlabs.io";

const TOKEN_PATH = "/v1/single-use-token/realtime_scribe";
const ALLOWED_SPEECH_PATHS = new Set([
  "/v1/speech-to-text",
  "/v1/forced-alignment",
  TOKEN_PATH,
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
/** How long 429 refusals must continue without a success before notifying. */
export const SPEECH_LIMIT_HOLD_MS = 2 * 60_000;

export interface CommunitySpeechServiceInputs {
  vault: Pick<CommunitySpeechCredential, "useApiKey"> &
    Partial<Pick<CommunitySpeechCredential, "lastVerifiedAt" | "activeGeneration">>;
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
  // refused key, credit or sustained limit without sending any paid probe.
  type Refusal = { since: number; at: number; verifiedAt: number };
  let keyRefusal: Refusal | undefined;
  let limitRefusal: Refusal | undefined;
  const verifiedAt = () => input.vault.lastVerifiedAt?.() ?? 0;
  const live = (refusal: Refusal | undefined, at: number) =>
    refusal !== undefined &&
    at - refusal.at <= SPEECH_REFUSAL_RECENT_MS &&
    verifiedAt() <= refusal.verifiedAt
      ? refusal
      : undefined;
  const refusedSince = (at: number) => {
    const key = live(keyRefusal, at);
    const limit = live(limitRefusal, at);
    const sustained =
      limit && limit.at - limit.since >= SPEECH_LIMIT_HOLD_MS ? limit : undefined;
    if (key && sustained) return Math.min(key.since, sustained.since);
    return key?.since ?? sustained?.since ?? null;
  };
  const noStore = { headers: { "cache-control": "no-store" } };
  const recordOutcome = (
    ok: boolean,
    countsAsSpeech: boolean,
    refusal: ElevenLabsRefusal | undefined,
    verifiedBefore: number,
  ) => {
    if (ok) {
      // Minting a single-use Karaoke token opens no stream and proves no credits.
      if (countsAsSpeech) keyRefusal = limitRefusal = undefined;
      return;
    }
    if (verifiedAt() !== verifiedBefore || !refusal) return;
    const at = now();
    if (refusal.httpStatus === 429)
      limitRefusal = { since: live(limitRefusal, at)?.since ?? at, at, verifiedAt: verifiedBefore };
    else if (
      [401, 402, 403].includes(refusal.httpStatus) ||
      (refusal.httpStatus === 400 && elevenLabsKeyProblem(refusal) !== undefined)
    )
      keyRefusal = { since: live(keyRefusal, at)?.since ?? at, at, verifiedAt: verifiedBefore };
  };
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
    if (request.method === "POST" && url.pathname === "/upgrade" && !url.search) {
      const bytes = new Uint8Array(await request.arrayBuffer());
      let item: Record<string, unknown> | null = null;
      if (bytes.byteLength <= 1_024) {
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            item = parsed as Record<string, unknown>;
        } catch {}
      }
      if (item?.ok === true) {
        recordOutcome(true, true, undefined, verifiedAt());
        return Response.json({ ok: true }, noStore);
      }
      if (Number.isSafeInteger(item?.httpStatus) && (item!.httpStatus as number) >= 400 && (item!.httpStatus as number) <= 599) {
        recordOutcome(false, true, {
          httpStatus: item!.httpStatus as number,
          ...(typeof item!.code === "string" ? { code: item!.code as ElevenLabsRefusal["code"] } : {}),
        }, verifiedAt());
        return Response.json({ ok: true }, noStore);
      }
      return Response.json({ error: "invalid_request" }, { status: 400, ...noStore });
    }
    if (request.method === "POST" && url.pathname === "/ready") {
      // Whether a key is configured now. Uses activeGeneration so readiness
      // checks never open the key agent, and never reaches the provider.
      try {
        const active = input.vault.activeGeneration
          ? (await input.vault.activeGeneration()) !== null
          : await input.vault.useApiKey(async (apiKey) => apiKey.length > 0);
        return Response.json(
          active ? { ready: true } : { error: "speech_credential_missing" },
          {
            status: active ? 200 : 503,
            headers: { "cache-control": "no-store" },
          },
        );
      } catch (error) {
        const missing =
          error instanceof Error &&
          error.message === "speech_credential_missing";
        return Response.json(
          {
            error: missing
              ? "speech_credential_missing"
              : "speech_credential_unavailable",
          },
          {
            status: 503,
            headers: { "cache-control": "no-store" },
          },
        );
      }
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
    const verifiedBefore = verifiedAt();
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
      const refusal = upstream.ok
        ? undefined
        : upstream.status === 400
          ? await readElevenLabsRefusal(
              new Response(responseBytes, { status: upstream.status }),
            )
          : { httpStatus: upstream.status };
      recordOutcome(upstream.ok, url.pathname !== TOKEN_PATH, refusal, verifiedBefore);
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
