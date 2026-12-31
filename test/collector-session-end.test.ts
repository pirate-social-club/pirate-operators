// The service may open a second exchange only after the first has provably
// ended. So a refusal inside the application has to arrive as a finished end
// through both peers, and an unconfirmed one must never look like it.
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { startupCollector } from "../services/linux-collector-binding.ts";
import { linuxCollectorPeer, type CollectorAdmission } from "../services/linux-collector-peer.ts";
import { collectorEnded, siteStart, type SitePins, type SiteVerifier } from "../services/linux-collector-start.ts";

const bootId = "a".repeat(64), mime = "application/x-ndjson", ready = async () => ({ initialized: true, bootId });
const stopId = "12345678-1234-4abc-8123-123456789abc", receipt = JSON.stringify({ status: "drained", stopId }) + "\n";
const digest = "0x" + "1".repeat(64);
const pins: SitePins = { choice: { generation: 1, targetDigest: digest }, installationId: "end", planDigest: digest,
  originalSha256: digest, registrationTransaction: digest, managedProfileHash: digest, managedProfileGeneration: 1,
  attachmentDigest: digest, custodyBindingDigest: digest, selectionDigest: digest,
  safe: { schema: "pirate.linux-web2-enrollment-evidence/1", transactionHash: digest, registrationBlock: "1",
    registrationBlockHash: digest, safeBlock: "2", safeBlockHash: digest, observedAt: "2026-01-01T00:00:00.000Z",
    configurationRevision: 1, configurationSha256: digest.slice(2) } as SitePins["safe"] };
const verify: SiteVerifier = async () => ({ bootId, pins, expectedLoaded: "", expiresAt: Date.now() + 60_000,
  lost: new AbortController().signal, check() {}, async beforeEnter() {} });

const stopped = (signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) resolve();
  signal.addEventListener("abort", () => resolve(), { once: true });
});

function site(run: Awaited<ReturnType<CollectorAdmission>>["run"], change = (reply: Response) => reply) {
  const startup = startupCollector(), peer = linuxCollectorPeer(true), jobs: Promise<void>[] = [];
  const wait = (job: Promise<void>) => { jobs.push(job); };
  const send = async (request: Request) => change(await peer(request, bootId, ready, async (id, signal) => {
    const grant = await verify("application", id, signal);
    return { ...grant, expectedStart: siteStart(id, pins), run };
  }, wait));
  /** One exchange as the service opens it. `stop` ends the request. */
  function open() {
    let input!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { input = controller; } });
    const write = (line: string) => input.enqueue(new TextEncoder().encode(line));
    write(siteStart(bootId, pins));
    const init = { method: "POST", headers: { "content-type": mime }, body, duplex: "half" };
    const reply = startup(new Request("http://private/collector", init), bootId, ready, send, verify, wait);
    return { reply, stop() { write(JSON.stringify({ action: "stop", stopId }) + "\n"); input.close(); } };
  }
  return { open, jobs };
}

test("a refusal inside the application ends both peers and leaves room for the next exchange", async () => {
  let runs = 0;
  const { open, jobs } = site(async ({ signal, enter }) => {
    if (++runs === 1) await enter(async () => { throw Error("poll_refused_403"); });
    await stopped(signal);
  });
  const first = open(), reader = (await first.reply).body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), collectorEnded("poll_refused_403"));
  first.stop();
  assert.equal(new TextDecoder().decode((await reader.read()).value), receipt);
  const second = open(), reply = await second.reply;
  assert.equal(reply.status, 200);
  while (runs < 2) await turn();
  second.stop();
  assert.equal(await reply.text(), receipt);
  await Promise.all(jobs);
});

test("a stop that crosses a refusal does not hide the reason, and one without a refusal names none", async () => {
  for (const refused of [true, false]) {
    const left = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const { open, jobs } = site(async ({ signal, enter }) => {
      void enter(() => held.promise);
      left.resolve();
      if (refused) throw Error("poll_refused_403");
      await stopped(signal);
      throw Error("stopped_403");
    });
    const only = open(), reply = await only.reply;
    await left.promise;
    // The refusal waits for the call that is still open. The stop arrives first.
    await turn();
    only.stop();
    await turn();
    held.resolve();
    assert.equal(await reply.text(), (refused ? collectorEnded("poll_refused_403") : "") + receipt);
    await Promise.all(jobs);
  }
});

for (const [name, change] of Object.entries<(reply: Response) => Response>({
  "a wrong receipt": reply => new Response(collectorEnded("poll_refused_403") + receipt, reply),
  "an end without a receipt": reply => new Response(collectorEnded("poll_refused_403"), reply),
  "another boot": reply => new Response(reply.body, { headers: { "content-type": mime, "x-pirate-boot": "b".repeat(64) } }),
  "a refusal": () => new Response(null, { status: 503 }),
})) test(name + " from the application is no end, and this boot opens no other exchange", async () => {
  let runs = 0;
  const { open } = site(async () => { runs++; throw Error("poll_refused_403"); }, change);
  const first = await open().reply;
  assert.equal(first.status, 200);
  await assert.rejects(first.text());
  const before = runs;
  assert.equal((await open().reply).status, 503);
  assert.equal(runs, before);
});

test("a stream that only broke is asked again, and opens nothing until the old call has settled", async () => {
  const held = Promise.withResolvers<void>();
  let runs = 0, broken = true;
  const { open } = site(async ({ signal, enter }) => {
    if (++runs === 1) await enter(() => held.promise);
    await stopped(signal);
  }, reply => broken ? new Response(new ReadableStream({ start(c) { c.error(Error("connection lost")); } }), reply) : reply);
  await assert.rejects((await open().reply).text());
  broken = false;
  // Its old run still holds the slot of the application.
  const second = open(), early = await Promise.race([second.reply, new Promise(resolve => setTimeout(resolve, 300, "waiting"))]);
  assert.deepEqual([early, runs], ["waiting", 1]);
  held.resolve();
  assert.equal((await second.reply).status, 200);
  while (runs < 2) await turn();
  second.stop();
  assert.equal(await (await second.reply).text(), receipt);
});
