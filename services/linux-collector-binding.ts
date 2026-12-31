import { collectorVerifier } from "./linux-collector-authority.ts";
import { CollectorUnproven, linuxCollectorPeer } from "./linux-collector-peer.ts";
import { collectorReplyLimit, readCollectorEnded, siteStart, type SiteVerifier } from "./linux-collector-start.ts";
export { siteStart, type SitePins, type SiteVerifier } from "./linux-collector-start.ts";

type Binding = (held: Request) => Promise<Response>;
const mime = "application/x-ndjson";

// Keep correlation local to this request. Pass the original body and
// cancellation signal to the existing peer without reading or teeing it.
export function privateCollectorRequest(request: Request, stage: "startup" | "application", send: Binding) {
  const { origin, pathname } = new URL(request.url);
  const id = /^\/collector\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(pathname)?.[1];
  if (!id || request.method !== "POST" || request.url !== origin + pathname ||
      (stage === "application" && origin !== "http://private")) return;
  const init = { method: request.method, headers: request.headers, body: request.body, signal: request.signal,
    redirect: "manual" as const, duplex: "half" };
  return { request: new Request("http://private/collector", init), path: pathname,
    verify: collectorVerifier(send, stage, id) };
}

// The outer connection can disappear. Keep the binding alive, send a separate
// stop and require the matching inner receipt through EOF before freeing it.
async function forward(send: Binding, path: string, bootId: string, opening: string, signal: AbortSignal) {
  const encoder = new TextEncoder();
  let stopId: string | undefined, cancelled = false, stop!: () => void;
  const body = new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
    start(controller) {
      controller.enqueue(encoder.encode(opening));
      stop = () => {
        if (cancelled || stopId) return;
        stopId = crypto.randomUUID();
        controller.enqueue(encoder.encode(JSON.stringify({ action: "stop", stopId }) + "\n"));
        controller.close();
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    },
  });
  const init = { method: "POST", headers: { "content-type": mime }, body, duplex: "half", redirect: "manual" as const };
  const reply = await send(new Request("http://private" + path, init));
  if (reply.status !== 200 || !reply.body || reply.headers.get("x-pirate-boot") !== bootId ||
      reply.headers.get("content-type") !== mime || reply.headers.has("content-encoding"))
    throw Error("collector_binding_failed");
  const reader = reply.body.getReader();
  let text = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    text += String.fromCharCode(...part.value);
    // The application may end by itself. Then ask for its receipt like for any end.
    if (readCollectorEnded(text).reason) stop();
    else if (text.length > collectorReplyLimit || (!stopId && text.includes("\n"))) {
      void reader.cancel().catch(() => {});
      throw Error("collector_binding_failed");
    }
  }
  const { reason, rest } = readCollectorEnded(text);
  if (cancelled || !stopId || rest !== JSON.stringify({ status: "drained", stopId }) + "\n")
    throw Error("collector_binding_unconfirmed");
  return reason;
}

export function startupCollector() {
  const peer = linuxCollectorPeer(true);
  let uncertain = false;
  return (request: Request, id: string, initialized: Parameters<typeof peer>[2], send: Binding,
    fixed: SiteVerifier | undefined, wait: Parameters<typeof peer>[4], authority?: Binding) => {
    const route = authority && privateCollectorRequest(request, "startup", authority);
    const verify = authority ? route?.verify : fixed;
    // Asked inside the slot, after any predecessor finished waiting. So headers
    // from here also say that the application confirmed the end of the last one.
    const confirmed = async () => {
      const current = await initialized();
      return uncertain ? undefined : current;
    };
    return peer(route?.request ?? request, id, confirmed, verify && (async (bootId, signal) => {
      const grant = await verify("startup", bootId, signal);
      const expectedStart = siteStart(bootId, grant.pins);
      return { ...grant, expectedStart, run: session => session.enter(async () => {
        let reason: string | undefined;
        try { reason = await forward(send, route?.path ?? "/collector", bootId, expectedStart, session.signal); }
        catch (error) {
          uncertain = true;
          throw new CollectorUnproven("collector_binding_unconfirmed", { cause: error });
        }
        // Confirmed, so the service may hear why.
        if (reason) throw Error(reason);
      }) };
    }), wait);
  };
}
