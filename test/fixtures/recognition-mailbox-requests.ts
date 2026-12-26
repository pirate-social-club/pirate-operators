import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { canonical, hashJson } from "../../packages/community/common.ts";
import {
  canonicalPath, signCanonicalRequest, type CanonicalWireRequest,
} from "../../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../../packages/recognition/canonical-transport.ts";
import { collectorFrames } from "../../packages/recognition/collector-stream.ts";
import { communityCanonicalFetch } from "../../services/community-canonical.ts";
import type { prepareSong } from "./recognition-songs.ts";
import type { ReservationFixture } from "../recognition-reservation-fixture.ts";

type Claim = { wire: CanonicalWireRequest; generation: number };
type Peer = "site" | "recognition" | "unknown" | "prior" | "stale" | "other";
type Site = Awaited<ReturnType<typeof prepareSong>>;
const receipt = "x-pirate-canonical-receipt";

export async function workerMailbox(t: TestContext, service: ReservationFixture, f: Site, lease = 5_000, enabled = true) {
  // Historical catalog fixtures predate installation IDs. Supply an independent
  // installation and opaque channel identities only to this isolated runtime.
  const sites = service.apps.map(({ f }) => ({
    config: f.configuration, installationId: crypto.randomUUID(),
    site: crypto.randomUUID(), recognition: crypto.randomUUID(),
    prior: crypto.randomUUID(), stale: crypto.randomUUID(),
  }));
  const compiled = await build({
    entryPoints: ["test/fixtures/recognition-mailbox-worker.ts"],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    external: ["cloudflare:workers", "node:*"],
  });
  const root = await mkdtemp(join(process.cwd(), ".local/recognition-requests-"));
  const start = () => new Miniflare({
    modules: true, script: compiled.outputFiles[0].text,
    compatibilityDate: "2026-07-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { MAIL: { className: "Mailbox", useSQLite: true } },
    durableObjectsPersist: root,
    bindings: {
      SITES: JSON.stringify(sites), ENABLED: String(enabled),
      LEASE_MS: String(lease),
    },
  });
  let runtime = start();
  t.after(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.ready;

  function site({ host, inputs, intent }: Site, rtt = 0, peer?: Peer) {
    const config = host.configuration;
    const installed = sites.find(s => s.config.communityId === config.communityId)!;
    const starts = { questions: 0, polls: 0, answers: 0, busy: 0, peakFrame: 0, headersAt: 0 };
    async function post(path: string, body?: string | Uint8Array<ArrayBuffer> | AsyncIterable<Uint8Array>, headers?: Record<string, string>) {
      if (path === canonicalPath) starts.questions++;
      if (path === "/collect") starts.polls++;
      if (path.startsWith("/frame/") || path.startsWith("/answer/") || path.startsWith("/upload/")) starts.answers++;
      if (body instanceof Uint8Array) starts.peakFrame = Math.max(starts.peakFrame, body.buffer.byteLength);
      // Model a full round trip per collector start, including empty polls.
      if (rtt && (path === "/collect" || path.startsWith("/upload/"))) await delay(rtt);
      const role = peer ?? (path === canonicalPath || path.startsWith("/cancel/") ? "recognition" : "site");
      const channel = role === "unknown" ? "" : role === "other" ? sites[1]!.site : installed[role];
      const init = { method: "POST", headers: { ...headers, "x-fixture-peer": channel }, body, duplex: "half" as const };
      const route = path === canonicalPath ? "/open" : path;
      const result = await runtime.dispatchFetch(service.profile.origin + "/v1/collector/" + config.communityId + route, init);
      if (path === canonicalPath) starts.headersAt = performance.now();
      if (result.status === 429) starts.busy++;
      return result;
    }
    const ask = (wire: CanonicalWireRequest, limit = 30_000) =>
      post(canonicalPath, canonical(wire), { "content-type": "application/json", "x-wait-ms": String(limit) });
    const client = canonicalCommunityClient({
      ...inputs,
      async transport(request) {
        assert.equal(request.url, config.app.origin + canonicalPath);
        const body = await request.text();
        const stop = () => { void cancel(JSON.parse(body)).catch(() => {}); };
        request.signal.throwIfAborted();
        request.signal.addEventListener("abort", stop, { once: true });
        try {
          const response = await post(canonicalPath, body, { "content-type": "application/json" });
          request.signal.throwIfAborted();
          return new Response(response.body as ReadableStream<Uint8Array> | null, {
            status: response.status, headers: Object.fromEntries(response.headers),
          });
        } finally {
          request.signal.removeEventListener("abort", stop);
        }
      },
    });
    async function poll() {
      const response = await post("/collect");
      if (response.status === 204) return;
      assert.equal(response.status, 200);
      return await response.json() as Claim;
    }
    async function collect() {
      const until = Date.now() + 5_000;
      do {
        const claim = await poll();
        if (claim) {
          assert.equal(claim.wire.payload.communityId, config.communityId);
          return claim;
        }
        await delay(15);
      } while (Date.now() < until);
      assert.fail("no signed question reached the collector");
    }
    async function produce({ wire }: Claim) {
      const reply = await communityCanonicalFetch(new Request(config.app.origin + canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
      }), host.ports.catalog!);
      assert.equal(reply.status, 200);
      return reply;
    }
    async function frame({ wire, generation }: Claim, reply: Response, bytes: Uint8Array<ArrayBuffer>, offset = 0, last = true) {
      const url = `/frame/${hashJson(wire)}/${generation}/${offset}/${Number(last)}`;
      const send = async () => (await post(url, bytes, {
        [receipt]: reply.headers.get(receipt)!, "content-type": reply.headers.get("content-type")!,
        "x-answer-status": String(reply.status),
      })).status;
      // A busy reader has no outstanding pull yet. Retry only this frame.
      const until = Date.now() + 2_000;
      let status = await send();
      while (status === 429 && Date.now() < until) {
        await delay(5);
        status = await send();
      }
      return status;
    }
    async function answer({ wire, generation }: Claim, reply: Response) {
      return (await post(`/answer/${hashJson(wire)}/${generation}`, new Uint8Array(await reply.arrayBuffer()), {
        [receipt]: reply.headers.get(receipt)!, "content-type": reply.headers.get("content-type")!,
        "x-answer-status": String(reply.status),
      })).status;
    }
    async function stream(question: Claim, full: Response, size: number) {
      const frames = collectorFrames(full.body!);
      let offset = 0;
      for (let bytes; (bytes = await frames.read());) {
        assert.equal(await frame(question, full, bytes, offset, offset + bytes.length === size), 204);
        offset += bytes.length;
      }
      frames.stop();
      assert.equal(offset, size);
    }
    async function upload({ wire, generation }: Claim, reply: Response, body?: Uint8Array<ArrayBuffer>) {
      async function* chunks() {
        const frames = collectorFrames(reply.body!);
        try {
          for (let bytes; (bytes = await frames.read());) yield bytes;
        } finally {
          frames.stop();
        }
      }
      return post(`/upload/${hashJson(wire)}/${generation}`, body ?? chunks(), {
        [receipt]: reply.headers.get(receipt)!, "content-type": reply.headers.get("content-type")!,
        "x-answer-status": String(reply.status),
      });
    }
    async function progress({ wire }: Claim) {
      return await (await post("/progress/" + hashJson(wire))).json() as {
        active: number; sent: number; reading: boolean; uploading: boolean; pending: number; waits: number;
      };
    }
    const signAudio = () => signCanonicalRequest(inputs.signer, config, "audio", { source: intent });
    const cancel = (wire: CanonicalWireRequest) => post("/cancel/" + hashJson(wire));
    return { post, ask, client, poll, collect, produce, frame, answer, stream, signAudio, cancel, starts, upload, progress };
  }
  return { ...site(f), site, async reopen() {
    await runtime.dispose();
    runtime = start();
    await runtime.ready;
  } };
}
