import { Bee, Bytes, FeedIndex, Identifier, PrivateKey, Reference, Topic } from "@ethersphere/bee-js";
import { invalidPaidWriter } from "./community-live-writer.ts";

interface Site {
  readonly installationId: string;
  readonly communityId: string;
  readonly origin: string;
  readonly generation: string;
}
interface Writer {
  readonly paidOwner: string;
  readonly hostWallet: string;
  readonly nodeUrl: string;
  readonly feedOwner: string;
}
interface Binding extends Site, Writer {
  fetch(request: Request): Promise<Response>;
}

/** Trusted service input only. The installer must supply a stable handle for
 * one writer lifetime and withdraw it before retiring that writer. */
export interface PrivateLiveWriter extends Site {
  current(): Binding | undefined;
}

export function bindPrivateWriter(selection: PrivateLiveWriter | undefined, writer: Writer) {
  if (!selection) return invalidPaidWriter();
  const { installationId, communityId, origin, generation } = selection;
  const binding = selection.current();
  if (!binding || !installationId || !communityId || !origin || !generation ||
      typeof binding.fetch !== "function" || new URL(writer.nodeUrl).origin !== writer.nodeUrl ||
      !writer.nodeUrl.startsWith("https://")) return invalidPaidWriter();
  const send = binding.fetch;
  const feed = new RegExp("^/feeds/" + writer.feedOwner + "/[0-9a-f]{64}$");
  const soc = new RegExp("^/soc/" + writer.feedOwner + "/[0-9a-f]{64}[?]sig=[0-9a-f]{130}$");
  function permitted(request: Request) {
    const path = request.url.slice(writer.nodeUrl.length);
    if (request.method === "GET") return feed.test(path) ||
      /^\/(health|readiness|addresses|chainstate|peers|stamps\/[0-9a-f]{64}|chunks\/[0-9a-f]{64}|bzz\/[0-9a-f]{64}\/)$/.test(path);
    return request.method === "POST" && (path === "/pirate-writer/bindings-check" || soc.test(path) ||
      /^\/bzz[?]name=((init(-r[0-9]+)?|segment-[1-9][0-9]*)\.m4s|playlist-[0-9]+\.m3u8)$/.test(path));
  }
  const current = () => {
    return selection.installationId === installationId && selection.communityId === communityId &&
      selection.origin === origin && selection.generation === generation &&
      selection.current() === binding && binding.fetch === send &&
      binding.installationId === installationId && binding.communityId === communityId &&
      binding.origin === origin && binding.generation === generation &&
      binding.nodeUrl === writer.nodeUrl && binding.paidOwner === writer.paidOwner &&
      binding.hostWallet === writer.hostWallet && binding.feedOwner === writer.feedOwner;
  };
  if (!current()) return invalidPaidWriter();
  return {
    binding, current, communityId, origin, installationId,
    async fetch(url: string, init: RequestInit) {
      const request = new Request(url, { ...init, redirect: "manual", credentials: "omit" });
      if (new URL(request.url).origin !== writer.nodeUrl || request.signal.aborted ||
          request.headers.has("origin") || request.headers.has("cookie") || !permitted(request) || !current()) invalidPaidWriter();
      const response = await send.call(binding, request);
      if (request.signal.aborted || !current() || response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        invalidPaidWriter();
      }
      return response;
    },
  };
}
export type BoundPrivateWriter = ReturnType<typeof bindPrivateWriter>;

// Bee 13 uses global fetch even on an instance with request options. Use
// its chunk and signature APIs with the same wire operations over the binding.
// No global interception, redirects, index selection or retries here.
export function privateBee(bee: Bee, key: PrivateKey, writer: BoundPrivateWriter, auth?: Record<string, string>) {
  const owner = key.publicKey().address();
  async function call(path: string, signal: AbortSignal, init?: RequestInit) {
    // Only a response from the paired writer can carry a refusal status.
    // A local 503 after dispatch must leave the journal's SOC intent armed.
    const response = await writer.fetch(writer.binding.nodeUrl + path, { headers: auth, ...init, signal })
      .catch(() => { throw new Error("live_writer_unavailable"); });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Object.assign(new Error("live_writer_refused"), { status: response.status });
    }
    return response;
  }
  async function post(path: string, batch: string, bytes: Uint8Array, mime: string, signal: AbortSignal) {
    const response = await call(path, signal, {
      method: "POST", body: new Uint8Array(bytes),
      headers: { ...auth, "swarm-postage-batch-id": batch, "content-type": mime },
    });
    const result = await response.json().catch(() => null) as { reference?: unknown } | null;
    if (typeof result?.reference !== "string") throw new Error("invalid_swarm_reference");
    return { reference: new Reference(result.reference) };
  }
  return {
    uploadFile(batch: string, bytes: Uint8Array, name: string, mime: string, signal: AbortSignal) {
      return post("/bzz?name=" + encodeURIComponent(name), batch, bytes, mime, signal);
    },
    feed(topic: Topic, signal: AbortSignal) {
      const identifier = (index: FeedIndex) => new Identifier(Bytes.keccak256(Bytes.concat(topic, index)));
      return {
        async downloadPayload(options?: { index: FeedIndex }) {
          if (!options) {
            const response = await call(`/feeds/${owner}/${topic}`, signal);
            return {
              payload: new Bytes(await response.arrayBuffer()),
              feedIndex: new FeedIndex(response.headers.get("swarm-feed-index") ?? ""),
              feedIndexNext: new FeedIndex(response.headers.get("swarm-feed-index-next") ?? ""),
            };
          }
          const { index } = options;
          const address = bee.calculateSingleOwnerChunkAddress(identifier(index), owner);
          const response = await call(`/chunks/${address}`, signal);
          const chunk = bee.unmarshalSingleOwnerChunk(new Uint8Array(await response.arrayBuffer()), address);
          if (chunk.span.toBigInt() > 4096n) throw new Error("invalid_live_feed_payload");
          return { payload: chunk.payload, feedIndex: index, feedIndexNext: index.next() };
        },
        async uploadPayload(batch: string, payload: string, { index }: { index: FeedIndex }) {
          const chunk = bee.makeContentAddressedChunk(Bytes.fromUtf8(payload));
          const signed = chunk.toSingleOwnerChunk(identifier(index), key);
          return post(`/soc/${owner}/${signed.identifier}?sig=${signed.signature}`,
            batch, chunk.data, "application/octet-stream", signal);
        },
      };
    },
  };
}
