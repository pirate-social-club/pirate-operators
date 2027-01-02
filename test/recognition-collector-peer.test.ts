import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { linuxCollectorPeer, type CollectorAdmission } from "../services/linux-collector-peer.ts";
import { collectorEnded, readCollectorEnded } from "../services/linux-collector-start.ts";

const boot = "a".repeat(64), mime = "application/x-ndjson";
const start = JSON.stringify({ action: "start", appBootId: boot }) + "\n";
const id = "12345678-1234-4abc-8123-123456789abc";
const stop = JSON.stringify({ action: "stop", stopId: id }) + "\n";
const receipt = JSON.stringify({ status: "drained", stopId: id }) + "\n";
const initialized = async () => ({ initialized: true, bootId: boot });
const gate = () => Promise.withResolvers<void>();

function channel(peer = linuxCollectorPeer()) {
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { input = controller; } });
  const send = (line: string) => input.enqueue(new TextEncoder().encode(line));
  const connection = new AbortController();
  const jobs: Promise<void>[] = [];
  function open(admit?: CollectorAdmission, read = initialized, type = mime) {
    const init = { method: "POST", headers: { "content-type": type }, body, duplex: "half", signal: connection.signal };
    return peer(new Request("http://private/collector", init), boot, read, admit, job => jobs.push(job));
  }
  return { open, send, connection, input, drained: () => Promise.all(jobs) };
}

type Grant = Awaited<ReturnType<CollectorAdmission>>;
function grant(run: Grant["run"], lost = new AbortController().signal): Grant {
  return { bootId: boot, lost, expiresAt: Date.now() + 60_000, check() { lost.throwIfAborted(); }, run };
}

test("private opening requires a selected local adapter, exact start and actual initialized boot", async () => {
  let admissions = 0;
  const admit = async () => { admissions++; throw Error(); };
  for (const line of [start.replace(boot, "b".repeat(64)), start.replace("}", ',"selected":true}'),
    start.replace("}", ',"action":"start"}'), " ".repeat(512), start.trimEnd()]) {
    const c = channel();
    c.send(line);
    c.input.close();
    assert.notEqual((await c.open(admit)).status, 200);
  }
  for (const [provider, value, type] of [
    [undefined, await initialized(), mime], [admit, await initialized(), "application/json"],
    [admit, { bootId: boot, initialized: false }, mime], [admit, { bootId: "b".repeat(64), initialized: true }, mime],
  ] as const) {
    const c = channel();
    c.send(start);
    assert.notEqual((await c.open(provider, async () => value, type)).status, 200);
  }
  assert.equal(admissions, 0);
});

test("headers precede confirmation, stop fences entry, receipt needs EOF and every entered call", async t => {
  const c = channel(), first = gate(), last = gate(), cancelled = gate(), running = gate();
  let entered = 0;
  const response = c.open(async () => grant(async ({ enter, signal }) => {
    signal.addEventListener("abort", () => cancelled.resolve());
    for (const pending of [first, last]) {
      void enter(() => { entered++; return pending.promise; }).catch(() => {});
    }
    running.resolve();
    await cancelled.promise;
    await assert.rejects(async () => enter(async () => { entered++; }));
  }));
  c.send(start.slice(0, 5));
  c.send(start.slice(5));
  const reply = await response;
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("content-type"), mime);
  assert.equal(reply.headers.get("x-pirate-boot"), boot);
  await running.promise;
  let answered = false;
  const reader = reply.body!.getReader();
  const result = reader.read().then(value => { answered = true; return value; });
  c.send(stop.slice(0, 1));
  await cancelled.promise;
  c.send(stop.slice(1));
  first.resolve();
  await turn();
  assert.equal(answered, false);
  c.input.close();
  await turn();
  assert.equal(answered, false);
  last.resolve();
  const bytes = await result;
  assert.equal(new TextDecoder().decode(bytes.value), receipt);
  assert.equal((await reader.read()).done, true);
  await c.drained();
  assert.equal(entered, 2);
  t.diagnostic(JSON.stringify({ entered, receipt: new TextDecoder().decode(bytes.value) }));
});

test("a replacement waits through response loss and reads current authority only after drain", async () => {
  const peer = linuxCollectorPeer(), a = channel(peer), b = channel(peer), pending = gate(), cancelled = gate();
  a.send(start);
  const response = await a.open(async () => grant(async ({ signal, enter }) => {
    signal.addEventListener("abort", () => cancelled.resolve());
    await enter(() => pending.promise);
  }));
  await turn();
  const duplicate = channel(peer);
  duplicate.send(start);
  assert.equal((await duplicate.open(async () => { throw Error(); })).status, 409);
  await response.body!.cancel();
  await cancelled.promise;
  let fresh = false, reads = 0, admitted = 0;
  b.send(start);
  const next = b.open(async () => {
    admitted++;
    return grant(async ({ signal }) => {
      assert(fresh);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
    });
  }, async () => { reads++; return initialized(); });
  await turn();
  assert.deepEqual([reads, admitted], [0, 0]);
  fresh = true;
  pending.resolve();
  const second = await next;
  await turn();
  assert.deepEqual([reads, admitted], [1, 1]);
  b.send(stop);
  b.input.close();
  assert.equal(await second.text(), receipt);
  await Promise.all([a.drained(), b.drained()]);
});

test("confirmation is interrupted on request loss, revocation and hard expiry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  for (const reason of ["error", "eof", "disconnect", "revoked", "expired"]) {
    const c = channel(), lost = new AbortController(), running = gate(), cancelled = gate();
    c.send(start);
    const reply = await c.open(async () => grant(async ({ signal }) => {
      running.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      cancelled.resolve();
    }, lost.signal));
    const result = reply.text().catch(() => "");
    await running.promise;
    t.mock.timers.tick(30_000);
    if (reason === "error") c.input.error(Error());
    if (reason === "eof") c.input.close();
    if (reason === "disconnect") c.connection.abort();
    if (reason === "revoked") lost.abort();
    if (reason === "expired") t.mock.timers.tick(30_000);
    await cancelled.promise;
    t.mock.timers.tick(10_001);
    assert.equal(await result, "");
    await c.drained();
  }
});

for (const cause of ["refusal", "revocation", "stop"]) {
  test(`${cause} fails the response by the drain deadline while entered work retains ownership`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
    const peer = linuxCollectorPeer(), a = channel(peer), b = channel(peer);
    const lost = new AbortController(), transport = gate(), running = gate(), cancelled = gate();
    a.send(start);
    const reply = await a.open(async () => grant(async ({ signal, enter }) => {
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      void enter(() => transport.promise);
      running.resolve();
      if (cause === "refusal") throw Error("poll_refused");
      await cancelled.promise;
    }, lost.signal));
    assert.equal(reply.status, 200);
    const reader = reply.body!.getReader();
    const first = reader.read().catch((error: unknown) => error);
    await running.promise;
    if (cause === "revocation") lost.abort();
    if (cause === "stop") {
      a.send(stop);
      a.input.close();
    }
    await cancelled.promise;
    await turn();
    let drained = false, reads = 0, admissions = 0;
    const done = a.drained().then(() => { drained = true; });
    t.mock.timers.tick(10_000);
    const failure = await Promise.race([first, turn()]);
    assert(failure instanceof Error, "expected an errored response before releasing the transport");
    assert.equal(failure.message, "collector_interrupted");

    b.send(start);
    const next = b.open(async () => {
      admissions++;
      return grant(async ({ signal }) => {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      });
    }, async () => { reads++; return initialized(); });
    await turn();
    assert.deepEqual([drained, reads, admissions], [false, 0, 0]);
    transport.resolve();
    await done;
    await assert.rejects(reader.read(), /collector_interrupted/);
    const fresh = await next;
    assert.equal(fresh.status, 200);
    await turn();
    assert.deepEqual([reads, admissions], [1, 1]);
    b.send(stop);
    b.input.close();
    assert.equal(await fresh.text(), receipt);
    await b.drained();
  });
}

test("a bad local grant, failed run or malformed stop never produces a receipt", async () => {
  for (const fault of ["boot", "expired", "denied", "failed", "extra", "invalid", "truncated"]) {
    const c = channel();
    c.send(start);
    let runs = 0;
    const reply = await c.open(async () => {
      const value = grant(async ({ signal }) => {
        runs++;
        if (fault === "failed") throw Error();
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      });
      if (fault === "boot") value.bootId = "b".repeat(64);
      if (fault === "expired") value.expiresAt = Date.now();
      if (fault === "denied") value.check = () => { throw Error(); };
      return value;
    });
    const result = reply.text().catch(() => "");
    await turn();
    if (["extra", "invalid", "truncated"].includes(fault)) {
      c.send(fault === "extra" ? stop + stop : fault === "invalid" ? stop.replace(id, "other") : stop.trimEnd());
      c.input.close();
    }
    assert.equal(await result, "");
    await c.drained();
    assert.equal(runs, ["boot", "expired", "denied"].includes(fault) ? 0 : 1);
  }
});

test("a site says that it ended by itself once every entered call has settled, and still needs a stop", async () => {
  for (const refused of ["run", "admission", "opening"]) {
    const peer = linuxCollectorPeer(true), c = channel(peer), transport = gate(), left = gate();
    c.send(start);
    const reply = await c.open(async () => {
      if (refused === "admission") throw Error("refused");
      return { ...grant(async ({ enter }) => {
        void enter(() => transport.promise);
        left.resolve();
        throw Error("poll_refused");
      }), expectedStart: refused === "opening" ? "another" : start };
    });
    const reader = reply.body!.getReader(), read = async () => new TextDecoder().decode((await reader.read()).value);
    const first = read();
    if (refused === "run") {
      await left.promise;
      // The refusal alone ends nothing here. That call is still under way.
      assert.equal(await Promise.race([first, turn().then(() => "pending")]), "pending");
      transport.resolve();
    }
    assert.equal(readCollectorEnded(await first).rest, "", refused);
    if (refused === "run") assert.equal(await first, collectorEnded("poll_refused"));
    const next = channel(peer);
    next.send(start);
    const waiting = next.open(async () => { throw Error("refused"); });
    assert.equal(await Promise.race([waiting, turn().then(() => "pending")]), "pending", refused);
    c.send(stop);
    c.input.close();
    assert.equal(await read(), receipt, refused);
    assert.equal((await reader.read()).done, true);
    await c.drained();
    assert.equal((await waiting).status, 200);
    next.connection.abort();
    await next.drained();
  }
});

test("stop during admission prevents a late start, and even an idle stop requires EOF", async () => {
  const c = channel(), admitted = gate(), reading = gate(), cancelled = gate();
  let runs = 0, finished = false;
  c.send(start);
  const response = await c.open(async (_, signal) => {
    reading.resolve();
    signal.addEventListener("abort", () => cancelled.resolve());
    await admitted.promise;
    return grant(async () => { runs++; });
  });
  const result = response.text().then(text => { finished = true; return text; });
  await reading.promise;
  c.send(stop);
  await cancelled.promise;
  admitted.resolve();
  await turn();
  assert.equal(finished, false);
  c.input.close();
  assert.equal(await result, receipt);
  assert.equal(runs, 0);
});

test("saved entry checks absolute time and local authority even before a timer fires", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  for (const expiry of [true, false]) {
    const c = channel(), running = gate(), resume = gate(), cancelled = gate();
    let allowed = true, effects = 0;
    c.send(start);
    const reply = await c.open(async () => ({
      ...grant(async ({ signal, enter }) => {
        signal.addEventListener("abort", () => cancelled.resolve());
        running.resolve();
        await resume.promise;
        await assert.rejects(async () => enter(async () => effects++));
      }),
      check() { if (!allowed) throw Error(); },
    }));
    await running.promise;
    if (expiry) t.mock.timers.setTime(Date.now() + 60_000);
    else allowed = false;
    resume.resolve();
    await cancelled.promise;
    c.send(stop);
    c.input.close();
    assert.equal(await reply.text(), receipt);
    assert.equal(effects, 0);
  }
});

test("a site beforeEnter failure reports its true reason instead of collector_ended, and drains quietly if already stopping", async () => {
  for (const mode of ["swallowed", "aborts_lost", "secondary_abort", "already_stopping"] as const) {
    const peer = linuxCollectorPeer(true), c = channel(peer), entered = gate(), release = gate();
    const lost = new AbortController();
    c.send(start);
    const reply = await c.open(async () => ({
      ...grant(async ({ signal, enter }) => {
        try {
          await enter(async () => {});
        } catch (error) {
          if (mode === "secondary_abort") throw new DOMException("Aborted", "AbortError");
          if (!signal.aborted) throw error;
        }
      }, lost.signal),
      expectedStart: start,
      async beforeEnter() {
        entered.resolve();
        if (mode === "already_stopping") await release.promise;
        if (mode === "aborts_lost") lost.abort();
        throw Error(mode === "aborts_lost" ? "collector_authority_required" : "collector_held");
      },
    }));
    const reader = reply.body!.getReader(), read = async () => new TextDecoder().decode((await reader.read()).value);
    await entered.promise;
    if (mode === "already_stopping") {
      c.send(stop);
      c.input.close();
      await turn();
      release.resolve();
      assert.equal(await read(), receipt, mode);
    } else {
      const expected = mode === "aborts_lost" ? "collector_authority_required" : "collector_held";
      assert.equal(await read(), collectorEnded(expected), mode);
      c.send(stop);
      c.input.close();
      assert.equal(await read(), receipt, mode);
    }
    assert.equal((await reader.read()).done, true, mode);
    await c.drained();
  }
});
