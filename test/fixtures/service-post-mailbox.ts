import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { build } from "esbuild";
import { mailboxClock } from "./mailbox-clock.ts";
import { Miniflare, Response as LocalResponse } from "miniflare";
import { canonical, hashJson } from "../../packages/community/common.ts";
import { canonicalPath, signCanonicalRequest, type CanonicalWireRequest } from "../../packages/recognition/canonical-protocol.ts";
import { collectorPost, receiptHeader } from "../../packages/recognition/collector-channel.ts";
import type { AcceptedIntent } from "../../packages/recognition/intent.ts";
import { recognitionRevisionRoute } from "../../services/recognition-revision-route.ts";
import { reservationSigner } from "../recognition-reservation-fixture.ts";
import type { web2FirstSongFixture } from "./web2-first-song.ts";

type Site = Awaited<ReturnType<typeof web2FirstSongFixture>>;

// The existing Worker fixture asks its registry for the settled configuration.
// Only the signed successor is installed in its SQLite mailbox.
export async function postMailbox(t: TestContext, site: Site, slots: Parameters<typeof recognitionRevisionRoute>[0], mailboxLeadMs = 0) {
  const route = recognitionRevisionRoute(slots);
  const current = site.application.configuration(), selected = slots.collector.practice!;
  const built = await build({ entryPoints: ["test/fixtures/recognition-mailbox-worker.ts"],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    plugins: mailboxClock(mailboxLeadMs), external: ["cloudflare:workers", "node:*"] });
  let direct = 0, polls = 0, audio = 0, answers = 0;
  const runtime = new Miniflare({
    cf: false, modules: true, script: built.outputFiles[0]!.text, compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { RECOGNITION_MAILBOX: { className: "Mailbox", useSQLite: true } },
    bindings: { SITES: canonical([selected]), SERVICE_CONFIGURATION_TRUST_JSON: canonical(slots.trust),
      LEASE_MS: "4000" },
    serviceBindings: { CURRENT: async () => LocalResponse.json(await site.application.liveConfiguration()) },
    outboundService: async () => { direct++; return new LocalResponse(null, { status: 403 }); },
  });
  t.after(() => runtime.dispose());
  await runtime.ready;
  const held = Promise.withResolvers<{ source: AcceptedIntent; operationId: string }>();
  const release = Promise.withResolvers<void>(), generations: number[] = [];
  const key = hashJson(selected.body);
  let paused: string | undefined, heldRequest: Request | undefined;
  async function send(request: Request) {
    const url = new URL(request.url);
    if (url.origin !== selected.body.serviceOrigin || !url.pathname.startsWith("/v1/collector/")) {
      direct++;
      throw Error("outside mailbox");
    }
    const poll = url.pathname.endsWith("/collect") && !url.pathname.includes("/challenge/");
    if (poll) polls++;
    const response = await runtime.dispatchFetch(request.url, {
      method: "POST", headers: Object.fromEntries(request.headers), signal: request.signal, duplex: "half",
      body: request.body ? request.body as unknown as AsyncIterable<Uint8Array> : undefined,
    }).catch(error => { request.signal.throwIfAborted(); throw error; });
    if (poll && response.status === 200) {
      const bytes = await response.arrayBuffer();
      const { wire, generation } = JSON.parse(new TextDecoder().decode(bytes)) as {
        wire: CanonicalWireRequest; generation: number;
      };
      if (wire.payload.action === "authorize") {
        const id = hashJson(wire);
        if (!paused) {
          paused = id;
          heldRequest = request;
          held.resolve(wire.body as unknown as { source: AcceptedIntent; operationId: string });
          await release.promise;
        }
        if (id === paused) generations.push(generation);
      }
      return new Response(bytes, { headers: Object.fromEntries(response.headers) });
    }
    if (response.ok && request.headers.has(receiptHeader)) {
      if (url.pathname.includes("/upload/")) audio++;
      if (url.pathname.includes("/answer/")) answers++;
    }
    return new Response(response.status === 204 ? null : response.body as ReadableStream<Uint8Array> | null, {
      status: response.status, headers: Object.fromEntries(response.headers),
    });
  }
  const transport = route.transport(current, reservationSigner, send);
  return {
    held, release, generations,
    isHeld: (request: Request) => request === heldRequest,
    get polls() { return polls; }, get direct() { return direct; },
    get audio() { return audio; }, get answers() { return answers; },
    question(request: Request) {
      assert.equal(request.url, selected.body.siteOrigin + canonicalPath);
      return transport(request);
    },
    async collect(request: Request) {
      assert.equal(request.headers.get("x-pirate-collector-selection"), key);
      return send(request);
    },
    async ask(source: AcceptedIntent, operationId: string) {
      const wire = await signCanonicalRequest(reservationSigner, current, "authorize", { source, operationId });
      return collectorPost(selected.body, reservationSigner, send, "/open", {
        headers: { "content-type": "application/json", "x-pirate-question-sha256": hashJson(wire), "x-wait-ms": "250" },
        body: canonical(wire), signal: AbortSignal.timeout(5000),
      });
    },
  };
}
