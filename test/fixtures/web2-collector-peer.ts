// The application of a site and the managed service that it polls. Listener and
// both application peers are real. The application's own work is simulated.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createUnixServer, request as unixRequest } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { collectorPost, collectorUrl, verifyCollectorProof, type CollectorSelection } from "../../packages/recognition/collector-channel.ts";
import { privateCollectorRequest, siteStart, startupCollector } from "../../services/linux-collector-binding.ts";
import { linuxCollectorPeer } from "../../services/linux-collector-peer.ts";
import type { LinuxCommunityEnv } from "../../services/linux-community.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";

export function collectorPeer({ runtime, authority, selection, publisher = web2Publisher, original, environment, cleanup, answers }: {
  runtime: string; authority: string; selection: CollectorSelection; publisher?: Parameters<typeof collectorPost>[1]; original: string;
  environment(bootId: string): LinuxCommunityEnv; cleanup: Array<() => unknown>;
  answers(state: { env: LinuxCommunityEnv; bootId: string }): void;
}) {
  // The managed service's side: one challenge, one valid signature for it.
  const challenges = new Set<string>(), polls: string[] = [];
  async function managedSite(request: Request) {
    if (request.url === collectorUrl(selection, "/challenge/collect")) {
      const nonce = "0x" + randomBytes(32).toString("hex");
      challenges.add(nonce);
      return Response.json({ nonce, expiresAt: Date.now() + 5000 });
    }
    assert.equal(request.url, collectorUrl(selection, "/collect"));
    const proof = await verifyCollectorProof(selection, "/collect", request.headers);
    assert(proof && challenges.delete(proof.nonce));
    polls.push(proof.nonce);
    return new Response(null, { status: 204 });
  }
  const authorityCall = (input: Request) => new Promise<Response>((resolve, reject) => {
    unixRequest({ socketPath: authority, path: new URL(input.url).pathname, method: input.method,
      signal: input.signal, agent: false }, res => resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
      status: res.statusCode, headers: { "content-type": res.headers["content-type"]! } }))).on("error", reject).end();
  });
  /** One application start: its boot directory, its loaded texts and its socket. */
  async function boot() {
    const bootId = randomBytes(32).toString("hex"), directory = await mkdtemp(join(runtime, "boot-"));
    await writeFile(join(directory, "web2-original.json"), original, { mode: 0o600 });
    const env = environment(bootId), ready = async () => ({ initialized: true, bootId });
    const startup = startupCollector(), peer = linuxCollectorPeer(true), jobs = new Set<Promise<void>>();
    const wait = (job: Promise<void>) => { jobs.add(job); void job.finally(() => jobs.delete(job)); };
    // Each entry passes the service's listener, as each step of a real poll does.
    const state = { env, bootId, directory, sessions: 0, entries: 0, open: false, pauseMs: 20,
      /** The next poll is answered with this, and a poll can be held. */
      refusal: undefined as string | undefined, held: undefined as Promise<void> | undefined,
      /** What the service told the application about the installation. */
      pins: undefined as Awaited<ReturnType<NonNullable<ReturnType<typeof privateCollectorRequest>>["verify"]>>["pins"] | undefined,
      /** The connections break and the application goes on. */
      cut: () => socket.closeAllConnections(),
      /** As if its process had ended: no answer to what it had begun. */
      crash: () => { socket.closeAllConnections(); socket.close(); } };
    const application = async (request: Request) => {
      const route = privateCollectorRequest(request, "application", authorityCall);
      assert(route);
      return peer(route.request, bootId, ready, async (id, signal) => {
        const grant = await route.verify("application", id, signal);
        state.pins = grant.pins;
        return { ...grant, expectedStart: siteStart(id, grant.pins), async run(session) {
          state.sessions++;
          state.open = true;
          try {
            while (!session.signal.aborted) {
              await session.enter(async () => {
                state.entries++;
                if (state.refusal) throw Error(state.refusal);
                await state.held;
                const reply = await collectorPost(selection, publisher, managedSite, "/collect", { signal: session.signal });
                assert.equal(reply.status, 204);
              });
              await delay(state.pauseMs, undefined, { signal: session.signal }).catch(() => {});
            }
          } catch (error) {
            // The product's poll loop also ends quietly once it was revoked.
            if (!session.signal.aborted) throw error;
          } finally { state.open = false; }
        } };
      }, wait);
    };
    const socket = createUnixServer((req, res) => {
      const loss = new AbortController();
      res.once("close", () => loss.abort());
      const incoming = new Request("http://private" + req.url, { method: req.method, signal: loss.signal, duplex: "half",
        headers: { "content-type": req.headers["content-type"]! }, body: Readable.toWeb(req) as ReadableStream<Uint8Array> } as RequestInit);
      void startup(incoming, bootId, ready, application, undefined, wait, authorityCall).then(async reply => {
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.flushHeaders();
        for await (const part of reply.body ?? []) res.write(part);
        res.end();
      }).catch(() => res.destroy());
    });
    socket.listen(join(directory, "serve.sock"));
    await once(socket, "listening");
    cleanup.unshift(async () => { socket.closeAllConnections(); socket.close(); await Promise.allSettled(jobs); });
    answers(state);
    return state;
  }
  return { boot, polls };
}
