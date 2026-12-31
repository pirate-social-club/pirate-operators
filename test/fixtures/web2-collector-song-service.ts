// The first song's service and application, joined by their real sockets. A
// test breaks one thing in between, and then the song has to post without
// anyone starting anything again.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, request as unixRequest } from "node:http";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { collectorUrl } from "../../packages/recognition/collector-channel.ts";
import { startupCollector } from "../../services/linux-collector-binding.ts";
import { createCollectorSession } from "../../services/linux-community.ts";
import "./service-user.ts";
import "./primary-service-key.ts";

// The registrar's test key has to be in place before these are loaded.
const { installedCollection } = await import("../../deploy/linux/web2-service.ts");
const { collectorSong } = await import("./web2-collector-song.ts");

export async function collectorSongService(t: TestContext) {
  const song = await collectorSong(t), { child, site, mailbox, selected, bootId, socketPath, authority } = song;
  const started = performance.now(), log = (event: string) => t.diagnostic(Math.round(performance.now() - started) + " ms " + event);
  const reasons: string[] = [], jobs: Promise<void>[] = [], deliveries = new Map<string, number>();
  const state = { polls: 0, exchanges: 0, reasons,
    /** Answers instead of the mailbox while it returns something. */
    refuse: undefined as ((request: Request) => Response | undefined) | undefined };
  const wait = (job: Promise<void>) => { jobs.push(job); };
  const authorityCall = (input: Request) => new Promise<Response>((resolve, reject) => {
    unixRequest({ socketPath: authority, path: new URL(input.url).pathname, method: input.method, signal: input.signal, agent: false },
      res => resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        status: res.statusCode, headers: { "content-type": res.headers["content-type"]! } }))).on("error", reject).end();
  });
  const env = { ...child, COLLECTOR_AUTHORITY: { fetch: authorityCall } };
  const app = createCollectorSession(undefined, async request => {
    const { pathname } = new URL(request.url), delivery = /\/(?:answer|upload)\/([^/]+)\//.exec(pathname);
    if (delivery && !pathname.includes("/challenge/")) deliveries.set(delivery[1]!, (deliveries.get(delivery[1]!) ?? 0) + 1);
    const refused = state.refuse?.(request);
    if (refused) return refused;
    const response = await mailbox.collect(request);
    if (request.url === collectorUrl(selected, "/collect") && response.ok) state.polls++;
    return response;
  });
  const startup = startupCollector(), ready = async () => ({ initialized: true, bootId });
  const server = createServer((req, res) => {
    state.exchanges++;
    const loss = new AbortController();
    res.once("close", () => loss.abort());
    const incoming = new Request("http://private" + req.url, { method: req.method, signal: loss.signal, duplex: "half",
      headers: { "content-type": req.headers["content-type"]! }, body: Readable.toWeb(req) as ReadableStream<Uint8Array> } as RequestInit);
    void startup(incoming, bootId, ready, request => app.fetch(request, env, { waitUntil: wait }), undefined, wait, authorityCall)
      .then(async reply => {
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.flushHeaders();
        for await (const part of reply.body ?? []) res.write(part);
        res.end();
      }).catch(() => res.destroy());
  });
  server.listen(socketPath);
  await once(server, "listening");
  /** The service's own wiring and times, with the one switch set to on. */
  function collect({ binding, ports }: Pick<typeof song, "binding" | "ports">) {
    const collection = installedCollection({ binding, collector: ports }, t.signal, true, { report: reason => {
      reasons.push(reason);
      log(reason);
    } });
    collection.attach(ports.installation);
    return collection;
  }
  let run: Pick<typeof song, "binding" | "ports" | "stop"> = song, collection = collect(run);
  // Also after a failed test, which would otherwise never end.
  t.after(async () => {
    await collection.close().catch(() => {});
    server.close();
    server.closeAllConnections();
  });
  mailbox.release.resolve();
  site.chain.releaseSafe();

  async function until(what: string, done: () => boolean, limitMs = 90_000) {
    const end = performance.now() + limitMs;
    while (!done()) {
      assert(performance.now() < end, "never: " + what + " " + JSON.stringify(state));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    log(what);
  }
  return {
    state, until, site,
    start: () => collection.collector.start(),
    /** This service stops as the setup's does, and the permanent one starts. */
    async handover() {
      await collection.close();
      assert(!existsSync(authority));
      await run.stop();
      run = await song.again();
      collection = collect(run);
      collection.collector.start();
      log("the next service");
    },
    /** The connections break and the application goes on. */
    cut: () => server.closeAllConnections(),
    /** Nobody restarts anything from here on. */
    async post() {
      const published = await site.publish(await site.login(), { deliver: async (_id, run) => { await run(); } });
      assert.equal(published.job.phase, "published");
      await site.assertPublicSong(published);
      log("published");
      assert.deepEqual([...deliveries].filter(([, times]) => times > 1), [], "a signed request was carried out again");
      assert.deepEqual([site.effects.broadcasts, site.effects.catalogUploads], [1, 1]);
    },
    async close() {
      await collection.close();
      await Promise.all(jobs);
      assert(!existsSync(song.at("control/collector-exchange.json")));
    },
  };
}
