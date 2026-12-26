import { canonical, hashJson, insist } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  authorizeCanonicalRequest,
  canonicalPath,
  canonicalRequestBody,
} from "../../packages/recognition/canonical-protocol.ts";
import { collectorFrames, collectorRelay } from "../../packages/recognition/collector-stream.ts";

interface Question {
  request: Request;
  answer(channel: symbol, response: Response): boolean;
}

// This header is only a routing hint. The caller still verifies the signature,
// configuration, expiry and exact reply bytes before using the answer.
function replyTo(response: Response) {
  try {
    return JSON.parse(response.headers.get("x-pirate-canonical-receipt") ?? "null")?.payload?.requestSha256;
  } catch {
    return undefined;
  }
}

/** Disconnected experiment only. A symbol models an already authenticated
 * site channel by object identity. No credentials or peer claims on the wire.
 * Only the site initiates collection. One slot preserves the original control. */
export function recognitionMailbox(site: CommunityConfig, channel: symbol, capacity: 1 | 8 = 8) {
  const pinned = structuredClone(site);
  const lifetime = new AbortController();
  const active = new Map<string, { audio: boolean; waiting?: Question }>();
  const relay = collectorRelay();
  let busy = 0;

  return {
    get stats() { return { ...relay.stats, active: busy }; },
    close() { lifetime.abort(); },
    async transport(request: Request): Promise<Response> {
      const signal = AbortSignal.any([request.signal, lifetime.signal]);
      signal.throwIfAborted();
      insist(request.method === "POST" && request.url === pinned.app.origin + canonicalPath,
        "mailbox_destination_changed", 403);
      // Count even questions still reading their bounded request body.
      insist(busy < capacity, "mailbox_busy", 503);
      busy++;
      const reply = Promise.withResolvers<Response>();
      const abort = () => reply.reject(signal.reason);
      let admitted: string | undefined;
      let answered = false;
      function release() {
        if (admitted) active.delete(admitted);
        busy--;
      }
      try {
        const wire = await canonicalRequestBody({ headers: request.headers, body: request.body, signal });
        const { payload } = await authorizeCanonicalRequest(wire, pinned);
        signal.throwIfAborted();
        const id = hashJson(wire), audio = payload.action === "audio";
        insist(!active.has(id), "mailbox_duplicate", 409);
        insist(!audio || [...active.values()].filter(q => q.audio).length < 2, "mailbox_busy", 503);
        const waiting: Question = {
          request: new Request(request.url, {
            method: "POST", redirect: "manual", signal,
            headers: { "content-type": "application/json" }, body: canonical(wire),
          }),
          answer(peer, response) {
            if (peer !== channel || signal.aborted || answered || admitted !== id) return false;
            if (response.ok && replyTo(response) !== id) return false;
            // Keep both capacity limits in force until the receiver is done.
            if (!response.body) {
              release();
              reply.resolve(response);
            } else {
              const sender = collectorFrames(response.body);
              const body = relay.stream(sender, audio, signal, release);
              reply.resolve(new Response(body, response));
            }
            answered = true;
            return true;
          },
        };
        admitted = id;
        active.set(id, { audio, waiting });
        signal.addEventListener("abort", abort, { once: true });
        return await reply.promise;
      } finally {
        signal.removeEventListener("abort", abort);
        if (!answered) release();
      }
    },
    collect(peer: symbol) {
      if (peer !== channel) return;
      for (const slot of active.values()) {
        const question = slot.waiting;
        if (!question || question.request.signal.aborted) continue;
        delete slot.waiting;
        return question;
      }
    },
  };
}
