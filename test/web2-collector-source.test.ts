// The installed source: setup ends and collection follows in the same service
// run, anything missing or changed keeps it closed, and every change ends the
// open session. The released configuration never reads any of it.
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, stat, utimes, writeFile } from "node:fs/promises";
import test from "node:test";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import { CollectorClosed } from "../deploy/linux/web2-collector-installation.ts";
import { closeAfterCollection } from "../deploy/linux/web2-service.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { collectorHost } from "./fixtures/web2-collector-host.ts";

async function until(what: string, done: () => boolean, reasons: string[] = []) {
  const end = Date.now() + 10_000;
  while (!done()) {
    assert(Date.now() < end, "never: " + what + " " + JSON.stringify(reasons));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("without its source the collection reads nothing and never collects", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const { collector, revocation } = site.collect(false);
  collector.start();
  assert.equal(await collector.run(), "disabled");
  assert.equal(await revocation.before("storage_changed", async () => 7), 7);
  assert.deepEqual([site.evidence.reads, site.evidence.inspections, app.sessions, site.readbacks, site.reasons], [0, 0, 0, [], []]);
  assert(!existsSync(site.socket));
});

test("the last setup step is followed by signed polls without a restart", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const practice = ["admission/web2-private-practice-activation.json", "plans/web2-private-practice-activation-applied.json"];
  for (const path of practice) await rm(site.at(path));
  const { collector, close } = site.collect(true);
  collector.start();
  assert.equal(await collector.run(), "disabled");
  assert.deepEqual(site.reasons, ["practice_not_activated"]);
  await collector.change(async () => { for (const path of practice) await site.save(path, site.files[path]); });
  await until("signed polls", () => site.polls.length > 2, site.reasons);
  assert(existsSync(site.socket));
  const running = collector.run();
  await close();
  assert.equal(await running, "drained");
  assert(!app.open && !existsSync(site.socket));
  assert.deepEqual(site.reasons, ["practice_not_activated"]);
});

type Site = Awaited<ReturnType<typeof collectorHost>>;
type App = Awaited<ReturnType<Site["boot"]>>;
/** Each case changes one thing and says how to put it back. */
type Change = (site: Site, app: App) => Promise<() => unknown> | (() => unknown);
const file = (path: string, value: (site: Site) => unknown): Change => async site => {
  await site.save(path, value(site));
  return () => site.files[path] === undefined ? rm(site.at(path)) : site.save(path, site.files[path]);
};
const evidence = (change: Partial<Site["evidence"]> | ((site: Site) => Partial<Site["evidence"]>)): Change => site => {
  const before = { ...site.evidence };
  Object.assign(site.evidence, typeof change === "function" ? change(site) : change);
  return () => {
    const { reads, verified, inspections } = site.evidence;
    Object.assign(site.evidence, before, { reads, verified, inspections });
  };
};
const other = "9".repeat(64);
/** A release that the same key signed for the same bootstrap. */
const launched = (change: (body: FullRelease) => object, application = false) => file("plans/web2-launch.json", s => {
  const release = s.host.sign(change(s.launch.release.body) as FullRelease);
  return { ...s.launch, release, ...(application ? { applicationRelease: s.host.sign(web2ApplicationReleaseBody(release.body)) } : {}) };
});
const changes: Record<string, Change> = {
  "an unfinished restart journal": file("plans/web2-private-practice-activation-restart.json", () => ({})),
  "the same original in another key order": file("plans/web2-original.json", s =>
    JSON.stringify(Object.fromEntries(Object.entries(s.files["plans/web2-original.json"] as object).reverse())) + "\n"),
  "a maintenance guard": file("maintenance/maintenance-guard.json", () => ({})),
  "an admission signed by someone else": file("admission/web2-host-admission.json", s => s.service.sign(s.admission)),
  "an admission for another draft": file("admission/web2-host-admission.json", s => s.host.sign({ ...s.admission, draftDigest: other })),
  "an expired admission": file("admission/web2-host-admission.json", s =>
    s.host.sign({ ...s.admission, issuedAt: Date.now() - 2000, expiresAt: Date.now() - 1000 })),
  "a publishing activation signed by someone else": file("admission/web2-publishing-activation.json", s => s.service.sign(s.activation.body)),
  "a receipt of another container": file("plans/web2-private-practice-activation-applied.json", s => ({
    ...s.files["plans/web2-private-practice-activation-applied.json"] as object, containers: [{ ...s.container, id: other }] })),
  "a renewed registration": evidence(s => ({ managed: { ...s.evidence.managed, registration: s.managedB.registration } })),
  "exchanged collector slots": evidence(s => ({ managed: { ...s.evidence.managed,
    slots: { original: s.slots.practice, practice: s.slots.original } } })),
  "another managed profile": evidence(s => ({ managed: { ...s.evidence.managed, managedProfileGeneration: 7 } })),
  "an unconfirmed storage pin": evidence(s => ({ pins: new Set([...s.evidence.pins].slice(1)) })),
  "a closed member gate": evidence({ refusal: new CollectorClosed("member_gate_closed") }),
  "an ended application": evidence({ alive: false }),
};

test("each missing or changed fact keeps collection closed until it is put back", { timeout: 120_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const { collector, close } = site.collect(true);
  const closed: Record<string, Change> = { ...changes,
    "a launch of a later generation": file("plans/web2-launch.json", s => ({ ...s.launch, minimumGeneration: 2 })),
    "a launch of an upgrade": file("plans/web2-launch.json", s => ({ ...s.launch, upgradeDigest: other })),
    "a launch with an unknown field": file("plans/web2-launch.json", s => ({ ...s.launch, other })),
    "a launch for another maintenance folder": file("plans/web2-launch.json", s => ({ ...s.launch, maintenanceDirectory: s.at("run") })),
    "a release of another kind": launched(body => ({ ...body, schema: "pirate.complete-linux-release/1" }), true),
    "an application release for another graph": launched(({ graph, ...body }) =>
      ({ ...body, graph: { ...graph, directoryRuntimeBinding: graph.directoryRuntimeBinding + " " } })),
    "an activation file elsewhere": launched(({ graph, ...body }) => ({ ...body, graph: { ...graph,
      applicationBindings: graph.applicationBindings.map(b => b.file ? { ...b, file: b.file + "-other" } : b) } })),
    "a graph without the collector": file("plans/web2-launch.json", s => {
      const { recognitionCollector: _, ...graph } = s.launch.release.body.graph;
      return { ...s.launch, release: s.host.sign({ ...s.launch.release.body, graph }) };
    }),
    "a second container": evidence(s => ({ containers: [s.container, { ...s.container, id: other }] })),
    "a container that started again": evidence(s => ({ containers: [{ ...s.container, startedAt: new Date().toISOString() }] })),
    "texts the host did not build": (_, a) => {
      const { env } = a;
      a.env = { ...env, RECOGNITION_PROFILE_JSON: "{}" };
      return () => { a.env = env; };
    },
    "a head before the registration": s => {
      const { safe } = s.directoryState;
      s.directoryState.safe = 50n;
      return () => { s.directoryState.safe = safe; };
    },
    "a head that is too old": s => {
      const { safeTimestamp } = s.directoryState;
      s.directoryState.safeTimestamp -= 300n;
      return () => { s.directoryState.safeTimestamp = safeTimestamp; };
    },
  };
  const said: Record<string, string> = {};
  for (const [name, change] of Object.entries(closed)) {
    const back = await change(site, app);
    const result = await collector.run().catch((error: Error) => "refused: " + error.message);
    said[name] = result === "disabled" ? site.reasons.at(-1)! : result;
    assert(result === "disabled" || result.startsWith("refused"), name + ": " + result);
    assert.equal(app.sessions, 0, name);
    await back();
  }
  // The readback would refuse most of these too, but only after it was asked.
  for (const name of ["a launch of a later generation", "a launch of an upgrade", "a launch with an unknown field",
    "a launch for another maintenance folder", "a release of another kind", "an application release for another graph",
    "an activation file elsewhere"]) assert.equal(said[name], "collector_launch_changed", name);
  t.diagnostic(JSON.stringify(said));
  void collector.run().catch(() => {});
  await until("a session with everything put back", () => app.entries > 2, site.reasons);
  await close();
});

test("each change found during a session drains it, and collection returns with the old state", { timeout: 120_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const { collector, close } = site.collect(true);
  for (const [name, change] of Object.entries(changes)) {
    const sessions = app.sessions, running = collector.run();
    void running.catch(() => {});
    await until("a session before " + name, () => app.sessions === sessions + 1 && app.open, site.reasons);
    const back = await change(site, app);
    assert.equal(await running, "drained", name);
    assert(!app.open && !existsSync(site.socket), name);
    await back();
  }
  await close();
});

test("the watch alone finds each change while the application asks for nothing", { timeout: 120_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  app.pauseMs = 3600_000;
  const { collector, close } = site.collect(true, { chainMs: 3600_000 });
  for (const [name, change] of Object.entries(changes)) {
    const { entries } = app, running = collector.run();
    void running.catch(() => {});
    await until("a session before " + name, () => app.entries === entries + 1 && app.open, site.reasons);
    // Past the end of that one entry, so that the holder reads nothing more.
    await new Promise(resolve => setTimeout(resolve, 100));
    const back = await change(site, app);
    assert.equal(await running, "drained", name);
    assert.equal(app.entries, entries + 1, name);
    await back();
  }
  await close();
});

test("a session reads every file each time and verifies equal bytes once", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { evidence: seen } = site;
  const { collector, close } = site.collect(true);
  const running = collector.run(), path = "admission/web2-host-admission.json", at = site.at(path);
  await until("many entries", () => app.entries > 10, site.reasons);
  assert.equal(seen.verified, 1);
  assert(seen.reads > 40, "reads " + seen.reads);
  // As long as before, in the same file and with the same time on it.
  const { ino, size, atime, mtime } = await stat(at);
  await writeFile(at, JSON.stringify(site.host.sign({ ...site.admission, draftDigest: other })) + "\n");
  await utimes(at, atime, mtime);
  const after = await stat(at);
  assert.deepEqual([after.ino, after.size], [ino, size]);
  assert.equal(await running, "drained");
  assert.deepEqual(site.reasons, ["installation_changed"]);
  await close();
});

test("an admission that runs out ends the session although no file has changed", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), expiresAt = Date.now() + 2500;
  await site.save("admission/web2-host-admission.json", site.host.sign({ ...site.admission, expiresAt }));
  const { collector, close } = site.collect(true), running = collector.run();
  await until("a session", () => app.entries > 2, site.reasons);
  // Both sides hold the same expiry, and either may notice it first.
  assert.match(await running, /^(drained|ended:collector_ended)$/);
  assert(Date.now() >= expiresAt - 50 && Date.now() < expiresAt + 1500, "ended " + (Date.now() - expiresAt));
  await assert.rejects(collector.run(), /web2_host_admission_expired/);
  await close();
});

test("an end that stays unconfirmed is reported after everything else has closed", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), steps: string[] = [];
  const collection = site.collect(true), running = collection.collector.run();
  await until("a session", () => app.open, site.reasons);
  app.crash();
  await assert.rejects(running, /web2_collector_drain_unconfirmed/);
  await assert.rejects(collection.close(), /web2_collector_drain_unconfirmed/);
  await closeAfterCollection(collection, async () => { steps.push("ingress", "lease"); }, reason => { steps.push(reason); });
  assert.deepEqual(steps, ["ingress", "lease", "web2_collector_drain_unconfirmed"]);
  // A failure of the rest is still the caller's.
  await assert.rejects(closeAfterCollection(collection, async () => { throw Error("lease_lost"); }, () => {}), /lease_lost/);
  assert(!existsSync(site.socket));
});

test("a change through the service waits until the session has drained", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const { collector, revocation, close } = site.collect(true);
  collector.start();
  for (const reason of ["primary_approval_changed", "storage_changed", "publishing_activation_changed"]) {
    await until("a session before " + reason, () => app.open, site.reasons);
    const { sessions } = app;
    await revocation.before(reason, async () => {
      assert(!app.open && !existsSync(site.socket), reason);
      assert.equal(app.sessions, sessions, reason);
    });
  }
  // The watcher and the gate cannot wait. They still stop it at once.
  for (const reason of ["application_ended", "member_gate_closed"]) {
    await until("a session before " + reason, () => app.open, site.reasons);
    const running = collector.run();
    revocation.revoke(reason);
    assert.equal(await running, "drained", reason);
    collector.start();
  }
  await close();
});

test("the slow retry opens collection once the safe head arrives, and a lower head ends it", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { directoryState } = site, { safe } = directoryState;
  directoryState.safe = 50n;
  const { collector, close } = site.collect(true, { retryMs: 100 });
  collector.start();
  await until("a closed answer", () => site.reasons.length === 1);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(site.reasons.length, 1, "one line for one reason");
  directoryState.safe = safe;
  await until("a session", () => app.entries > 2, site.reasons);
  directoryState.safe = safe - 1n;
  await until("the end of that session", () => site.reasons.includes("chain_head_went_back"), site.reasons);
  await until("the drain", () => !app.open && !existsSync(site.socket), site.reasons);
  await close();
});

test("a chain that never answers ends the session at its limit", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const { collector, close } = site.collect(true, { chainMs: 50, viewMs: 1200 });
  const running = collector.run();
  await until("a session", () => app.entries > 2, site.reasons);
  const silence = Promise.withResolvers<void>(), since = performance.now();
  site.chain.silence = silence.promise;
  assert.equal(await running, "drained");
  const lasted = performance.now() - since;
  assert(lasted > 600 && lasted < 1700, "ended after " + lasted);
  assert.deepEqual(site.reasons, ["chain_not_answering"]);
  assert(site.chain.pending > 0, "the request still hangs");
  // The same silence ends a lookup, so that nothing waits behind it.
  assert.equal(await collector.run(), "disabled");
  silence.resolve();
  await close();
});

test("a silent chain hides no local change, and its late answer changes nothing", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot(), { directoryState } = site, { safe } = directoryState;
  // The application asks for nothing here, so only the real watch can see it.
  app.pauseMs = 60_000;
  const { collector, close } = site.collect(true, { watchMs: 1000, chainMs: 50 });
  const running = collector.run();
  await until("a session", () => app.open, site.reasons);
  const silence = Promise.withResolvers<void>();
  site.chain.silence = silence.promise;
  await until("a hanging refresh", () => site.chain.pending > 0, site.reasons);
  const back = await changes["an admission for another draft"]!(site, app), since = performance.now();
  assert.equal(await running, "drained");
  assert(performance.now() - since < 2000, "drained after " + (performance.now() - since));
  assert.deepEqual(site.reasons, ["installation_changed"]);
  await back();
  // Had the late, higher head counted, the present one would seem to go back.
  directoryState.safe = safe + 1n;
  site.chain.silence = undefined;
  silence.resolve();
  await until("the late answer", () => site.chain.pending === 0);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(site.chain.pending, 0);
  directoryState.safe = safe;
  void collector.run().catch(() => {});
  await until("a new session", () => app.sessions === 2 && app.open, site.reasons);
  assert.deepEqual(site.reasons, ["installation_changed"]);
  await close();
});

test("neither a change nor the stop waits for a lookup that hangs", { timeout: 60_000 }, async t => {
  for (const part of ["chain", "evidence"] as const) {
    const site = await collectorHost(t);
    await site.boot();
    const silence = Promise.withResolvers<void>();
    site[part].silence = silence.promise;
    const { collector, revocation, close } = site.collect(true);
    collector.start();
    await until("a hanging lookup", () => site[part].pending > 0);
    const { pending } = site[part], since = performance.now();
    assert.equal(await revocation.before("storage_changed", async () => 7), 7);
    collector.start();
    await until("another one", () => site[part].pending > pending);
    await close();
    assert(performance.now() - since < 1000, part);
    silence.resolve();
  }
});
