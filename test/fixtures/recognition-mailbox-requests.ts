import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { generateKeyPairSync } from "node:crypto";
import { Miniflare, Response as MiniflareResponse, type Request as MiniflareRequest } from "miniflare";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { collectorProof, collectorUrl, proofHeader, recognitionMailboxTransport, type CollectorSelection } from "../../packages/recognition/collector-channel.ts";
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

type Clocks = { worker: number; mailbox: number };

export async function workerMailbox(t: TestContext, service: ReservationFixture, f: Site, lease = 5_000, enabled = true,
  mailboxLeadMs: number | Clocks = 0) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "fixture", spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const control = crypto.randomUUID();
  const sites = service.apps.map(({ f: { configuration: config } }) => {
    assert.ok("installationId" in config && config.installationId);
    const selection: CollectorSelection = {
      schema: "pirate.recognition-collector/1", installationId: config.installationId, communityId: config.communityId,
      configurationSha256: hashJson(config), siteOrigin: config.app.origin, publisher: config.publisher,
      serviceOrigin: service.profile.origin, signer: service.profile.signer,
    };
    return signRecord(selection, trust, privateKey.export({ type: "pkcs8", format: "der" }));
  });
  const compiled = await build({
    entryPoints: ["test/fixtures/recognition-mailbox-worker.ts"],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    external: ["cloudflare:workers", "node:*"],
    // Give only the Durable Object a different clock, including at consumption.
    plugins: typeof mailboxLeadMs === "object" ? [{ name: "fixed-clocks", setup(build) {
      build.onLoad({ filter: /\/(recognition-mailbox|shared-recognition-collector|collector-channel|canonical-protocol)\.ts$/ }, async ({ path }) => {
        const role = path.endsWith("/recognition-mailbox.ts") ? "mailbox" : "worker";
        const clock = `import { env as clocks } from "cloudflare:workers"; const Date = { now: () => clocks.${role} };\n`;
        return { loader: "ts", contents: clock + await readFile(path, "utf8") };
      });
    } }] : mailboxLeadMs ? [{ name: "mailbox-clock", setup(build) {
      build.onLoad({ filter: /\/recognition-mailbox\.ts$/ }, async ({ path }) => ({
        loader: "ts",
        contents: `const Date = { now: () => globalThis.Date.now() + ${mailboxLeadMs} };\n` + await readFile(path, "utf8"),
      }));
    } }] : [],
  });
  const root = await mkdtemp(join(process.cwd(), ".local/recognition-requests-"));
  const start = (mode?: "disabled" | "tampered", clocks = mailboxLeadMs) => new Miniflare({
    modules: true, script: compiled.outputFiles[0].text,
    compatibilityDate: "2026-07-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { RECOGNITION_MAILBOX: { className: "Mailbox", useSQLite: true } },
    durableObjectsPersist: root,
    bindings: {
      ...(typeof clocks === "object" ? clocks : {}),
      SITES: JSON.stringify(!enabled || mode === "disabled" ? [] : mode === "tampered"
        ? sites.map(s => ({ ...s, body: { ...s.body, installationId: hashJson("retired") } })) : sites),
      SERVICE_CONFIGURATION_TRUST_JSON: JSON.stringify(trust), CONTROL: control,
      LEASE_MS: String(lease),
    },
    serviceBindings: { CURRENT: async (request: MiniflareRequest) =>
      MiniflareResponse.json(await service.collectorConfiguration(new URL(request.url).pathname.slice(1))) },
  });
  let runtime = start();
  t.after(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.ready;

  function site({ host, inputs, intent }: Site, rtt = 0, peer?: Peer) {
    const config = host.configuration;
    const selection = sites.find(s => s.body.communityId === config.communityId)!.body;
    const raw = (path: string, headers: Record<string, string>, body?: string | Uint8Array<ArrayBuffer> | AsyncIterable<Uint8Array>, signal?: AbortSignal) =>
      runtime.dispatchFetch(collectorUrl(selection, path), { method: "POST", headers, body, signal, duplex: "half" });
    async function proof(path: string, expiresAt?: number, headers: Record<string, string> = {}): Promise<Record<string, string>> {
      const result = await raw("/challenge" + path, {});
      if (result.status !== 200 || peer === "unknown") return {};
      const challenge = await result.json() as { nonce: string; expiresAt: number };
      if (expiresAt !== undefined) challenge.expiresAt = Date.now() + expiresAt;
      const role = peer ?? (path === "/open" || path.startsWith("/cancel/") ? "recognition" : "site");
      const signer = role === "recognition" ? inputs.signer : role === "other"
        ? service.apps[1]!.f.ports.catalog!.publisher : host.ports.catalog!.publisher;
      const scope = role === "prior" ? { ...selection, installationId: hashJson("retired") }
        : role === "stale" ? { ...selection, configurationSha256: hashJson("old") } : selection;
      return { [proofHeader]: await collectorProof(scope, signer, path, new Headers(headers), challenge) };
    }
    const starts = { questions: 0, polls: 0, answers: 0, busy: 0, peakFrame: 0, headersAt: 0 };
    async function post(path: string, body?: string | Uint8Array<ArrayBuffer> | AsyncIterable<Uint8Array>, headers?: Record<string, string>) {
      if (path === canonicalPath) starts.questions++;
      if (path === "/collect") starts.polls++;
      if (path.startsWith("/frame/") || path.startsWith("/answer/") || path.startsWith("/upload/")) starts.answers++;
      if (body instanceof Uint8Array) starts.peakFrame = Math.max(starts.peakFrame, body.buffer.byteLength);
      // Model a full round trip per collector start, including empty polls.
      if (rtt && (path === "/collect" || path.startsWith("/upload/"))) await delay(rtt);
      const route = path === canonicalPath ? "/open" : path;
      const metadata = { ...headers };
      if (route === "/open") metadata["x-pirate-question-sha256"] = hashJson(JSON.parse(body as string));
      const auth: Record<string, string> = /^\/(frame|progress)\//.test(path) ? { "x-control": control } : await proof(route, undefined, metadata);
      const result = await raw(route, { ...metadata, ...auth }, body);
      if (path === canonicalPath) starts.headersAt = performance.now();
      if (result.status === 429) starts.busy++;
      return result;
    }
    const ask = (wire: CanonicalWireRequest, limit = 30_000) =>
      post(canonicalPath, canonical(wire), { "content-type": "application/json", "x-wait-ms": String(limit) });
    async function send(request: Request) {
      const route = new URL(request.url).pathname.split("/").slice(4).join("/");
      if (route === "challenge/open") starts.questions++;
      const headers = Object.fromEntries(request.headers);
      if (peer === "unknown") delete headers[proofHeader];
      const response = await raw("/" + route, headers,
        request.body ? request.body as unknown as AsyncIterable<Uint8Array> : undefined, request.signal)
        .catch(error => { request.signal.throwIfAborted(); throw error; });
      if (route === "open") starts.headersAt = performance.now();
      return new Response(response.body as ReadableStream<Uint8Array> | null, {
        status: response.status, headers: Object.fromEntries(response.headers),
      });
    }
    const client = canonicalCommunityClient({ ...inputs,
      transport: recognitionMailboxTransport(selection, inputs.signer, send) });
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
    return { raw, send, proof, selection, post, ask, client, poll, collect, produce, frame, answer, stream, signAudio, cancel, starts, upload, progress };
  }
  return { ...site(f), site, async reopen(mode?: "disabled" | "tampered", clocks?: Clocks) {
    await runtime.dispose();
    runtime = start(mode, clocks);
    await runtime.ready;
  } };
}
