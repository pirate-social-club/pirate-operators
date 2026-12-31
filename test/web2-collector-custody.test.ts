// The record of an open exchange is all that a new service knows about it. If
// it were dropped or misread, a second exchange could open beside the first.
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { collectorCustody } from "../deploy/linux/web2-collector-custody.ts";

const application = { key: "application", id: "1".repeat(64), startedAt: "2026-12-31T08:00:00Z" };
const signal = new AbortController().signal;

async function place(t: TestContext) {
  const control = await realpath(await mkdtemp(join(tmpdir(), "custody-"))), directory = join(control, "service-boot-1");
  t.after(() => rm(control, { recursive: true, force: true }));
  await mkdir(directory, { mode: 0o700 });
  const state = { held: true, over: true, asked: [] as unknown[] }, file = join(control, "collector-exchange.json");
  const lease = { directory, async assertHeld() { assert(state.held, "lease_lost"); } } as unknown as OperationLease;
  // Nobody listens here, so only the container's own end can prove anything.
  const exchange = { socketPath: join(control, "boot-abcdef/serve.sock"), bootId: "a".repeat(64), running: [application] };
  const service = () => collectorCustody(lease, async row => { state.asked.push(row); return state.over; });
  return { state, file, exchange, service };
}

test("an open exchange outlives its service, and its exact container's end closes it", async t => {
  const { state, file, exchange, service } = await place(t), first = service();
  await first.settle(signal);
  await first.open(exchange);
  await assert.rejects(first.open(exchange), /collector_exchange_open/);
  assert.equal(first.unproven(), true);
  const second = service();
  state.over = false;
  await assert.rejects(second.settle(signal), /previous_exchange_unproven/);
  await assert.rejects(second.open(exchange), /collector_exchange_open/);
  state.over = true;
  await second.settle(signal);
  assert.deepEqual(state.asked, [application, application]);
  assert(!existsSync(file));
  await second.open(exchange);
});

test("nothing opens before this service has looked for an earlier exchange", async t => {
  const { exchange, service } = await place(t);
  await assert.rejects(service().open(exchange), /collector_exchange_open/);
});

test("a lost lease neither opens an exchange nor clears one", async t => {
  const { state, file, exchange, service } = await place(t), first = service();
  await first.settle(signal);
  state.held = false;
  await assert.rejects(first.open(exchange), /lease_lost/);
  assert(!existsSync(file));
  state.held = true;
  await first.open(exchange);
  const before = await readFile(file, "utf8");
  state.held = false;
  await assert.rejects(service().settle(signal), /lease_lost/);
  assert.equal(await readFile(file, "utf8"), before);
});

test("a record that cannot be read or trusted keeps collection closed", async t => {
  const { file, exchange, service } = await place(t), first = service();
  await first.settle(signal);
  await first.open(exchange);
  const good = JSON.parse(await readFile(file, "utf8"));
  await rm(file);
  for (const [text, mode] of [["", 0o600], ["{}", 0o600], [JSON.stringify({ ...good, bootId: "b" }), 0o600],
    [JSON.stringify({ ...good, application: { ...application, id: 1 } }), 0o600], [JSON.stringify(good), 0o644]] as const) {
    await writeFile(file, text);
    await chmod(file, mode);
    await assert.rejects(service().settle(signal));
    assert(existsSync(file), text);
    await rm(file);
  }
});
