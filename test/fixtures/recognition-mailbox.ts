import { canonical, insist } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  authorizeCanonicalRequest,
  canonicalPath,
  canonicalRequestBody,
} from "../../packages/recognition/canonical-protocol.ts";

interface Question {
  request: Request;
  answer(channel: symbol, response: Response): boolean;
}

/** Disconnected experiment only. A symbol models an already authenticated
 * site channel by object identity. No credentials or peer claims on the wire.
 * The service can enqueue one request. Only the site initiates collection. */
export function recognitionMailbox(site: CommunityConfig, channel: symbol) {
  const pinned = structuredClone(site);
  let busy = false;
  let waiting: Question | undefined;

  return {
    async transport(request: Request): Promise<Response> {
      const { signal } = request;
      signal.throwIfAborted();
      insist(request.method === "POST" && request.url === pinned.app.origin + canonicalPath,
        "mailbox_destination_changed", 403);
      insist(!busy, "mailbox_busy", 503);
      busy = true;
      const reply = Promise.withResolvers<Response>();
      const abort = () => reply.reject(signal.reason);
      try {
        // Check scope before disclosure. The site still verifies the full
        // request independently and the client verifies the original receipt.
        const wire = await canonicalRequestBody(request);
        await authorizeCanonicalRequest(wire, pinned);
        signal.throwIfAborted();
        let answered = false;
        waiting = {
          request: new Request(request.url, {
            method: "POST", redirect: "manual", signal,
            headers: { "content-type": "application/json" }, body: canonical(wire),
          }),
          answer(peer, response) {
            if (peer !== channel || signal.aborted || answered) return false;
            answered = true;
            reply.resolve(response);
            return true;
          },
        };
        signal.addEventListener("abort", abort, { once: true });
        return await reply.promise;
      } finally {
        signal.removeEventListener("abort", abort);
        waiting = undefined;
        busy = false;
      }
    },
    collect(peer: symbol) {
      if (peer !== channel || waiting?.request.signal.aborted) return;
      const question = waiting;
      waiting = undefined;
      return question;
    },
  };
}
