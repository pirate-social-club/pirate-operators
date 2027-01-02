import { siteStart, type SiteVerifier } from "./linux-collector-start.ts";

type Stage = Parameters<SiteVerifier>[0];
type PrivateSend = (request: Request) => Promise<Response>;

function requireDecision(ok: unknown): asserts ok {
  if (!ok) throw Error("collector_authority_required");
}

// Only the private workerd binding may supply send. Never fall back to
// global fetch. The id is routing data from this held request, not a grant.
export function collectorVerifier(send: PrivateSend, recipient: Stage, id: string): SiteVerifier {
  return async (stage, boot, signal) => {
    requireDecision(stage === recipient && /^[a-f0-9-]{36}$/.test(id) && /^[a-f0-9]{64}$/.test(boot));
    const failed = new AbortController(), lost = AbortSignal.any([signal, failed.signal]);
    let expiresAt = Infinity;
    function check() {
      lost.throwIfAborted();
      requireDecision(Date.now() < expiresAt);
    }

    async function ask(action: "admit" | "enter") {
      check();
      const path = "/" + id + "/" + boot + "/" + stage + "/" + action + "/" + crypto.randomUUID();
      const limit = AbortSignal.any([lost, AbortSignal.timeout(10_000)]);
      const end = Date.now() + 10_000;
      async function read() {
        const response = await send(new Request("http://private" + path, {
          method: "POST", redirect: "manual", signal: limit,
        }));
        const reader = response.body?.getReader();
        requireDecision(reader);
        const cancel = () => { void reader.cancel().catch(() => {}); };
        limit.addEventListener("abort", cancel, { once: true });
        try {
          limit.throwIfAborted();
          requireDecision(response.status === 200 && !response.redirected &&
            response.headers.get("content-type") === "application/json" && !response.headers.has("content-encoding"));
          let body = "";
          for (;;) {
            const part = await reader.read();
            limit.throwIfAborted();
            if (part.done) break;
            requireDecision(body.length + part.value.length <= (action === "enter" ? 192 : 8704));
            body += String.fromCharCode(...part.value);
          }
          check();
          requireDecision(Date.now() < end);
          return { body, path };
        } catch (error) { cancel(); throw error; }
        finally { limit.removeEventListener("abort", cancel); }
      }
      // Bound even a transport which never delivers headers or observes
      // cancellation. Never retry or reuse the last positive response.
      return new Promise<{ body: string; path: string }>((resolve, reject) => {
        const stop = () => reject(Error("collector_authority_unavailable"));
        limit.addEventListener("abort", stop, { once: true });
        void read().then(resolve, reject).finally(() => limit.removeEventListener("abort", stop));
      });
    }

    // Decode only the independent issuer response. The peer still compares
    // the unparsed opening with siteStart and owns cancellation and drain.
    const { body, path } = await ask("admit");
    const [, expiry, expectedLoaded, opening] = JSON.parse(body);
    requireDecision(Number.isSafeInteger(expiry) && typeof expectedLoaded === "string" &&
      typeof opening === "string" && body === JSON.stringify([path, expiry, expectedLoaded, opening]));
    const { digest } = JSON.parse(expectedLoaded);
    requireDecision(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) &&
      expectedLoaded === JSON.stringify({ bootId: boot, digest }));
    const { installation: pins } = JSON.parse(opening);
    requireDecision(siteStart(boot, pins) === opening);
    expiresAt = expiry;
    check();
    return {
      bootId: boot, pins, expiresAt, expectedLoaded, lost, check,
      async beforeEnter() {
        try {
          const reply = await ask("enter");
          requireDecision(reply.body === JSON.stringify([reply.path]));
          check();
        } catch (error) { failed.abort(); throw error; }
      },
    };
  };
}
