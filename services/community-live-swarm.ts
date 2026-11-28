// Bounded asynchronous Swarm publication for browser-produced live HLS. R2 is
// the recovery journal; Swarm is the only playback source when this transport
// is selected. Feed updates are ordered, while immutable media uploads use
// bounded parallelism.
import { Bee, PrivateKey, Topic } from "@ethersphere/bee-js";
import type { LiveBroadcastView, LivePublicationView } from "../packages/community/live.ts";
import type { LiveMediaTransport, LiveTransportUpload } from "./community-live-transport.ts";

export interface SwarmLiveConfig {
  readonly nodeUrl: string;
  readonly gatewayUrl: string;
  readonly postageBatchId: string;
  readonly feedPrivateKey: string;
}
interface PublicationEvent {
  sequence: number;
  path: string;
  kind: "media" | "playlist" | "master";
  status: "pending" | "uploading" | "confirmed" | "failed" | "skipped";
  byteLength: number;
  receivedAtMs: number;
  attempts: number;
  reference?: string;
  confirmedAtMs?: number;
  error?: string;
}
interface PublicationState {
  schema: "pirate.community-live-swarm-publication/1";
  communityId: string;
  broadcastId: string;
  feedOwner: string;
  feedTopic: string;
  gatewayUrl: string;
  nextSequence: number;
  events: PublicationEvent[];
  updatedAtMs: number;
}
interface Runtime {
  state?: PublicationState;
  queue: PublicationEvent[];
  active: Map<number, Promise<void>>;
  feedChain: Promise<void>;
  pumping: boolean;
  drainPromise?: Promise<void>;
}
const SCHEMA = "pirate.community-live-swarm-publication/1" as const;
const PARALLEL_MEDIA_UPLOADS = 2;
const RETRIES = 3;

function validHex(value: string, length: number, name: string) {
  if (!new RegExp(`^(0x)?[0-9a-fA-F]{${length}}$`).test(value)) throw new Error(name);
  return value.replace(/^0x/, "").toLowerCase();
}
function stateKey(communityId: string, broadcastId: string) {
  return `live/${communityId}/broadcast/${broadcastId}/swarm-publication.json`;
}
function versionKey(communityId: string, broadcastId: string, event: PublicationEvent) {
  return `live/${communityId}/broadcast/${broadcastId}/swarm-version/${String(event.sequence).padStart(8, "0")}/${event.path}`;
}
async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const object = await bucket.get(key);
  return object ? JSON.parse(await object.text()) as T : null;
}
async function writeJson(bucket: R2Bucket, key: string, value: unknown) {
  await bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
}
function referenceHex(value: unknown): string {
  if (typeof value === "string") return validHex(value, 64, "invalid_swarm_reference");
  const row = value as { toHex?: () => string; reference?: unknown };
  if (typeof row?.toHex === "function") return validHex(row.toHex(), 64, "invalid_swarm_reference");
  return referenceHex(row?.reference);
}
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function kindOf(path: string): PublicationEvent["kind"] {
  if (path === "live.m3u8") return "playlist";
  if (path.endsWith(".m3u8")) return "master";
  return "media";
}
function rewritePlaylist(text: string, referenceFor: (path: string) => string | undefined, gatewayUrl: string) {
  const gateway = gatewayUrl.replace(/\/+$/, "");
  const referenceUrl = (path: string) => {
    const reference = referenceFor(path);
    return reference ? `${gateway}/bzz/${reference}/` : undefined;
  };
  return text.split(/(\r?\n)/).map((part) => {
    if (part === "\n" || part === "\r\n" || !part.trim()) return part;
    const map = /^(\s*#EXT-X-MAP:URI=")([^"]+)(".*)$/.exec(part);
    if (map) {
      const url = referenceUrl(map[2]!);
      if (!url) throw new Error(`swarm_reference_missing:${map[2]}`);
      return map[1] + url + map[3];
    }
    if (!part.trimStart().startsWith("#")) {
      const name = part.trim();
      const url = referenceUrl(name);
      if (!url) throw new Error(`swarm_reference_missing:${name}`);
      return part.slice(0, part.indexOf(name)) + url;
    }
    return part;
  }).join("");
}

export function swarmConfiguration(env: Record<string, string | undefined>): SwarmLiveConfig | null {
  const nodeUrl = env.LIVE_SWARM_NODE_URL, gatewayUrl = env.LIVE_SWARM_GATEWAY_URL,
    postageBatchId = env.LIVE_SWARM_POSTAGE_BATCH_ID, feedPrivateKey = env.LIVE_SWARM_FEED_PRIVATE_KEY;
  if (!nodeUrl && !gatewayUrl && !postageBatchId && !feedPrivateKey) return null;
  if (!nodeUrl || !gatewayUrl || !postageBatchId || !feedPrivateKey)
    throw new Error("live_swarm_configuration_incomplete");
  new URL(nodeUrl); new URL(gatewayUrl);
  validHex(postageBatchId, 64, "invalid_swarm_batch");
  validHex(feedPrivateKey, 64, "invalid_swarm_feed_key");
  return { nodeUrl, gatewayUrl, postageBatchId, feedPrivateKey };
}

export function createSwarmLiveTransport(bucket: R2Bucket, config: SwarmLiveConfig): LiveMediaTransport {
  const bee = new Bee(config.nodeUrl, { timeout: 20_000 });
  const key = new PrivateKey(config.feedPrivateKey.replace(/^0x/, ""));
  const owner = key.publicKey().address().toHex();
  const runtimes = new Map<string, Runtime>();
  const runtimeFor = (broadcast: LiveBroadcastView) => {
    const id = `${broadcast.communityId}/${broadcast.id}`;
    let runtime = runtimes.get(id);
    if (!runtime) {
      runtime = { queue: [], active: new Map(), feedChain: Promise.resolve(), pumping: false };
      runtimes.set(id, runtime);
    }
    return runtime;
  };
  async function topicFor(broadcast: LiveBroadcastView) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pirate-live/${broadcast.communityId}/${broadcast.id}`));
    return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  async function load(broadcast: LiveBroadcastView, runtime: Runtime) {
    if (runtime.state) return runtime.state;
    const stored = await readJson<PublicationState>(bucket, stateKey(broadcast.communityId, broadcast.id));
    if (stored?.schema === SCHEMA && stored.communityId === broadcast.communityId && stored.broadcastId === broadcast.id) {
      runtime.state = stored;
      const recoverable = stored.events
        .filter((event) => event.status === "pending" || event.status === "uploading")
        .sort((a, b) => a.sequence - b.sequence);
      for (const event of recoverable) {
        event.status = "pending";
        if (!runtime.queue.some((row) => row.sequence === event.sequence)) runtime.queue.push(event);
      }
      if (recoverable.length) void pump(broadcast, runtime);
      return stored;
    }
    const state: PublicationState = {
      schema: SCHEMA,
      communityId: broadcast.communityId,
      broadcastId: broadcast.id,
      feedOwner: owner,
      feedTopic: await topicFor(broadcast),
      gatewayUrl: config.gatewayUrl.replace(/\/+$/, ""),
      nextSequence: 1,
      events: [],
      updatedAtMs: Date.now(),
    };
    runtime.state = state;
    await writeJson(bucket, stateKey(broadcast.communityId, broadcast.id), state);
    return state;
  }
  async function save(broadcast: LiveBroadcastView, runtime: Runtime) {
    if (!runtime.state) return;
    runtime.state.updatedAtMs = Date.now();
    await writeJson(bucket, stateKey(broadcast.communityId, broadcast.id), runtime.state);
  }
  function eventFor(state: PublicationState, sequence: number) {
    return state.events.find((event) => event.sequence === sequence);
  }
  async function updateEvent(broadcast: LiveBroadcastView, runtime: Runtime, sequence: number, patch: Partial<PublicationEvent>) {
    const state = await load(broadcast, runtime), event = eventFor(state, sequence);
    if (!event) throw new Error("swarm_publication_event_missing");
    Object.assign(event, patch);
    await save(broadcast, runtime);
  }
  async function publishMedia(broadcast: LiveBroadcastView, runtime: Runtime, event: PublicationEvent) {
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      try {
        await updateEvent(broadcast, runtime, event.sequence, { status: "uploading", attempts: attempt, error: undefined });
        const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, event));
        if (!object) throw new Error("swarm_versioned_media_missing");
        const bytes = new Uint8Array(await object.arrayBuffer());
        const uploaded = await bee.file.upload(config.postageBatchId, bytes, event.path, { contentType: event.path.endsWith(".m4s") ? "video/mp4" : "application/octet-stream" });
        const reference = referenceHex(uploaded.reference);
        await updateEvent(broadcast, runtime, event.sequence, { status: "confirmed", reference, confirmedAtMs: Date.now(), error: undefined });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await updateEvent(broadcast, runtime, event.sequence, { status: attempt === RETRIES ? "failed" : "pending", error: message });
        if (attempt < RETRIES) await sleep(250 * attempt);
      }
    }
  }
  async function waitForPriorMedia(broadcast: LiveBroadcastView, runtime: Runtime, sequence: number) {
    const state = await load(broadcast, runtime);
    const prior = state.events.filter((event) => event.sequence < sequence && event.kind === "media");
    for (const event of prior) {
      const active = runtime.active.get(event.sequence);
      if (active) await active;
    }
    const latest = await load(broadcast, runtime);
    const missing = latest.events.find((event) => event.sequence < sequence && event.kind === "media" && !event.reference);
    if (missing) throw new Error(`swarm_media_unpublished:${missing.path}:${missing.error ?? missing.status}`);
  }
  async function publishPlaylist(broadcast: LiveBroadcastView, runtime: Runtime, event: PublicationEvent) {
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      try {
        await updateEvent(broadcast, runtime, event.sequence, { status: "uploading", attempts: attempt, error: undefined });
        await waitForPriorMedia(broadcast, runtime, event.sequence);
        const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, event));
        if (!object) throw new Error("swarm_versioned_playlist_missing");
        const original = new TextDecoder().decode(await object.arrayBuffer());
        const state = await load(broadcast, runtime);
        const rewritten = rewritePlaylist(original, (path) => {
          const candidates = state.events.filter((row) => row.kind === "media" && row.path === path && row.sequence < event.sequence && row.reference);
          return candidates.at(-1)?.reference;
        }, state.gatewayUrl);
        const topic = new Topic(state.feedTopic);
        const writer = bee.feed.makeWriter(topic, key);
        const uploaded = await writer.uploadPayload(config.postageBatchId, rewritten);
        await updateEvent(broadcast, runtime, event.sequence, {
          status: "confirmed", reference: referenceHex(uploaded.reference), confirmedAtMs: Date.now(), error: undefined,
        });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await updateEvent(broadcast, runtime, event.sequence, { status: attempt === RETRIES ? "failed" : "pending", error: message });
        if (attempt < RETRIES) await sleep(250 * attempt);
      }
    }
  }
  async function pump(broadcast: LiveBroadcastView, runtime: Runtime) {
    if (runtime.pumping) return;
    runtime.pumping = true;
    try {
      while (runtime.queue.length) {
        const event = runtime.queue.shift()!;
        if (event.kind === "master") {
          await updateEvent(broadcast, runtime, event.sequence, { status: "skipped", confirmedAtMs: Date.now() });
          continue;
        }
        if (event.kind === "playlist") {
          runtime.feedChain = runtime.feedChain.then(() => publishPlaylist(broadcast, runtime, event));
          continue;
        }
        if (runtime.active.size >= PARALLEL_MEDIA_UPLOADS) {
          runtime.queue.unshift(event);
          await Promise.race(runtime.active.values());
          continue;
        }
        const active = publishMedia(broadcast, runtime, event).finally(() => {
          runtime.active.delete(event.sequence);
          void pump(broadcast, runtime);
        });
        runtime.active.set(event.sequence, active);
      }
    } finally {
      runtime.pumping = false;
      if (runtime.queue.length) void pump(broadcast, runtime);
    }
  }
  function summarize(mode: "local-service" | "swarm", playback: "service" | "direct-gateway", state?: PublicationState, runtime?: Runtime): LivePublicationView {
    const events = state?.events ?? [];
    const failed = events.filter((event) => event.status === "failed");
    const confirmed = events.filter((event) => event.status === "confirmed" || event.status === "skipped");
    return {
      mode, playback,
      pendingFiles: events.filter((event) => event.kind === "media" && event.status === "pending").length,
      activeUploads: runtime?.active.size ?? events.filter((event) => event.status === "uploading").length,
      pendingPlaylistUpdates: events.filter((event) => event.kind === "playlist" && event.status !== "confirmed" && event.status !== "failed").length,
      confirmedFiles: confirmed.filter((event) => event.kind === "media").length,
      confirmedPlaylistUpdates: events.filter((event) => event.kind === "playlist" && event.status === "confirmed").length,
      confirmedBytes: confirmed.reduce((sum, event) => sum + event.byteLength, 0),
      failedFiles: failed.length,
      ...(failed.at(-1)?.error ? { lastError: failed.at(-1)!.error! } : {}),
    };
  }
  return {
    mode: "swarm",
    playback: "direct-gateway",
    async accept(input) {
      const runtime = runtimeFor(input.broadcast), state = await load(input.broadcast, runtime);
      const event: PublicationEvent = {
        sequence: state.nextSequence++,
        path: input.path,
        kind: kindOf(input.path),
        status: "pending",
        byteLength: input.bytes.byteLength,
        receivedAtMs: Date.now(),
        attempts: 0,
      };
      await bucket.put(versionKey(input.broadcast.communityId, input.broadcast.id, event), input.bytes, {
        httpMetadata: { contentType: input.contentType },
      });
      state.events.push(event);
      await save(input.broadcast, runtime);
      runtime.queue.push(event);
      void pump(input.broadcast, runtime);
    },
    async readPlaylist(broadcast) {
      const runtime = runtimeFor(broadcast), state = await load(broadcast, runtime);
      try {
        const reader = bee.feed.makeReader(new Topic(state.feedTopic), key.publicKey().address());
        const result = await reader.downloadPayload();
        return result.payload.toUint8Array();
      } catch {
        return null;
      }
    },
    async readMedia(broadcast, path) {
      const runtime = runtimeFor(broadcast), state = await load(broadcast, runtime);
      const row = [...state.events].reverse().find((event) => event.kind === "media" && event.path === path && event.reference);
      if (!row?.reference) return null;
      try {
        const response = await fetch(`${config.nodeUrl.replace(/\/+$/, "")}/bzz/${row.reference}/`);
        if (!response.ok) return null;
        return new Uint8Array(await response.arrayBuffer());
      } catch {
        return null;
      }
    },
    async status(broadcast) {
      const runtime = runtimeFor(broadcast), state = await load(broadcast, runtime);
      return summarize("swarm", "direct-gateway", state, runtime);
    },
    async drain(broadcast) {
      const runtime = runtimeFor(broadcast);
      void pump(broadcast, runtime);
      while (runtime.pumping || runtime.queue.length || runtime.active.size) {
        await Promise.race([...runtime.active.values(), sleep(25)]);
      }
      await runtime.feedChain;
    },
  };
}
