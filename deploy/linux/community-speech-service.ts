import { insist } from "../../packages/community/common.ts";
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

export interface CommunitySpeechServiceInputs {
  vault: Pick<CommunitySpeechCredential, "useApiKey">;
  upstreamOrigin?: string;
  send?: SpeechProbeTransport;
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

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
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

    try {
      const upstream = await input.vault.useApiKey(async (apiKey) => {
        insist(apiKey.length > 0, "speech_credential_unavailable", 503);
        const headers = new Headers();
        headers.set("xi-api-key", apiKey);
        if (contentType) headers.set("content-type", contentType);
        if (accept) headers.set("accept", accept);
        const target = `${upstreamOrigin}${url.pathname}${url.search}`;
        return send(
          new Request(target, {
            method: "POST",
            headers,
            body: bodyBytes.byteLength > 0 ? bodyBytes : undefined,
            redirect: "manual",
          }),
        );
      });
      const responseBytes = new Uint8Array(await upstream.arrayBuffer());
      const replyHeaders = new Headers({ "cache-control": "no-store" });
      const replyType = upstream.headers.get("content-type");
      if (replyType) replyHeaders.set("content-type", replyType);
      return new Response(responseBytes, {
        status: upstream.status,
        headers: replyHeaders,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("not_configured") ||
        message.includes("speech_credential_missing") ||
        message.includes("speech_credential_unavailable") ||
        message.includes("no_saved")
      ) {
        return Response.json(
          { error: "speech_credential_unavailable" },
          { status: 503, headers: { "cache-control": "no-store" } },
        );
      }
      return Response.json(
        { error: "speech_proxy_unavailable" },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
  };
}
