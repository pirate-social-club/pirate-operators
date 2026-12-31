// Posting has to come back without a person, but a second exchange beside an
// unfinished one could post a song twice. So every way a session can end is
// followed here until polls arrive again, or until it is clear why they must not.
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { CollectorClosed } from "../deploy/linux/web2-collector-installation.ts";
import { collectorHost } from "./fixtures/web2-collector-host.ts";

const quick = { firstRetryMs: 20, retryMs: 200, reasonMs: 3600_000 };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: string, done: () => boolean, reasons: string[] = []) {
  const end = Date.now() + 25_000;
  while (!done()) {
    assert(Date.now() < end, "never: " + what + " " + JSON.stringify(reasons));
    await pause(10);
  }
}

test("a refused poll ends the session, is named once, and polls return by themselves", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { collector, close } = site.collect(true, quick);
  collector.start();
  await until("polls", () => site.polls.length > 2, site.reasons);
  app.refusal = "poll_refused_403";
  const { sessions } = app;
  await until("three more refused sessions", () => app.sessions >= sessions + 3, site.reasons);
  assert.deepEqual(site.reasons, ["application_ended_poll_refused_403"]);
  app.refusal = undefined;
  const { length } = site.polls;
  await until("polls again", () => site.polls.length > length + 2, site.reasons);
  await close();
  assert(!app.open && !existsSync(site.at("control/collector-exchange.json")));
});

test("a cut connection is followed by a new session once the old one has drained", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { collector, close } = site.collect(true, quick);
  const held = Promise.withResolvers<void>();
  collector.start();
  await until("polls", () => site.polls.length > 2, site.reasons);
  app.held = held.promise;
  const { entries } = app;
  await until("a call under way", () => app.entries > entries, site.reasons);
  await pause(50);
  const { sessions } = app, { length } = site.polls;
  app.cut();
  await pause(1500);
  assert.equal(app.sessions, sessions, "no second session beside a call that still runs");
  let changed = false;
  const change = collector.change(async () => { changed = true; });
  await pause(500);
  assert.equal(changed, false, "no change beside it either");
  app.held = undefined;
  held.resolve();
  await change;
  await until("polls again", () => app.sessions > sessions && site.polls.length > length + 2, site.reasons);
  await close();
});

test("a file caught between its two names costs one verification and not the session", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { collector, close } = site.collect(true, quick);
  collector.start();
  await until("polls", () => site.polls.length > 2, site.reasons);
  // As its writer leaves it for a moment, or for good after a power loss.
  for (const path of ["plans/web2-launch.json", "admission/web2-host-admission.json"]) {
    const file = site.at(path), other = join(dirname(file), ".unfinished-" + basename(file) + "." + randomUUID());
    const { verified } = site.evidence, { length } = site.polls;
    await link(file, other);
    await until("polls after " + path, () => site.polls.length > length + 5 && site.evidence.verified > verified, site.reasons);
    assert(!existsSync(other), path);
    const after = { verified: site.evidence.verified, polls: site.polls.length };
    await until("later polls", () => site.polls.length > after.polls + 5, site.reasons);
    assert.equal(site.evidence.verified, after.verified, "equal bytes are not verified again");
  }
  assert.deepEqual([app.sessions, site.reasons], [1, []]);
  await close();
});

test("a check that is refused once ends the session, and the next one opens by itself", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { collector, close } = site.collect(true, quick);
  collector.start();
  await until("polls", () => site.polls.length > 2, site.reasons);
  site.evidence.refusal = new CollectorClosed("read_failed_once");
  await until("the end of the session", () => site.reasons.length > 0 && !app.open);
  site.evidence.refusal = undefined;
  const { length } = site.polls;
  await until("polls again", () => app.sessions === 2 && site.polls.length > length + 2, site.reasons);
  assert.deepEqual(site.reasons, ["read_failed_once"]);
  await close();
});

test("a new service proves the end of an earlier exchange before it collects or changes anything", { timeout: 120_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), first = site.collect(true, quick);
  const held = Promise.withResolvers<void>();
  first.collector.start();
  await until("polls", () => site.polls.length > 2, site.reasons);
  app.held = held.promise;
  const { entries } = app;
  await until("a call under way", () => app.entries > entries, site.reasons);
  await pause(50);
  app.cut();
  await assert.rejects(first.close(), /drain_unconfirmed/);
  assert(existsSync(site.at("control/collector-exchange.json")));
  const { sessions } = app, second = site.collect(true, quick);
  let changed = 0;
  const change = () => second.collector.change(async () => ++changed);
  second.collector.start();
  await assert.rejects(change(), /previous_exchange_unproven/);
  await until("the reason", () => site.reasons.includes("previous_exchange_unproven"), site.reasons);
  // None of these says that this application has ended.
  const [container] = site.evidence.containers;
  site.evidence.unreadable = true;
  await assert.rejects(change(), /previous_exchange_unproven/);
  site.evidence.unreadable = false;
  site.evidence.containers = [{ ...container!, id: "7".repeat(64), startedAt: new Date().toISOString() }];
  await assert.rejects(change(), /previous_exchange_unproven/);
  assert.deepEqual([app.sessions, changed], [sessions, 0]);
  // The same container started again. What it was doing is over.
  app.crash();
  held.resolve();
  site.evidence.containers = [{ ...container!, startedAt: new Date().toISOString() }];
  const next = await site.boot();
  assert.equal(await change(), 1);
  await until("polls of the new application", () => next.entries > 2, site.reasons);
  await second.close();
  assert(!existsSync(site.at("control/collector-exchange.json")));
});
