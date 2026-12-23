import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canGetHandle, createHandleStep, hasHandle, labelProblem, needsHandle, type HandleStepState,
} from "./handle-step.ts";
import {
  canonicalHandleLabel, createPirateNamesHttp, decodeClaim, decodeMine,
  PirateNamesError, type PirateNamesPort,
} from "./pirate-names.ts";
import {
  fixtureClaim, fixtureMine, fixtureQuote, fixtureSuggestion,
} from "../../test/pirate-names-fixtures.ts";
import { fallbackUserName } from "./fallback-name.ts";

const flush = () => new Promise<void>(done => setImmediate(done));
function harness(names: Partial<PirateNamesPort>, opts: { offered?: boolean } = {}) {
  const timers: (() => void)[] = [];
  const offered = new Set<string>(opts.offered ? ["account-a"] : []);
  let keys = 0, owner: string | null = "account-a";
  const port: PirateNamesPort = {
    mine: async () => fixtureMine(),
    suggest: async () => fixtureSuggestion(),
    quote: async label => fixtureQuote(label),
    claim: async label => fixtureClaim(label, "consumed"),
    claimStatus: async () => fixtureClaim("quiet-harbor-4821", "consumed"),
    ...names,
  };
  const step = createHandleStep({
    owner: () => owner, names: port, newKey: () => "fixture-idempotency-" + ++keys,
    changed: () => {},
    offered: o => offered.has(o), markOffered: o => { offered.add(o); },
    setTimer: run => { timers.push(run); return timers.length; },
    clearTimer: () => {},
  });
  return {
    step, keys: () => keys,
    state: (): HandleStepState => step.state(),
    setOwner: (value: string | null) => { owner = value; step.sync(); },
    /** Runs every queued timer once (debounced quote, claim polls). */
    tick: async () => { for (const run of timers.splice(0)) run(); await flush(); await flush(); },
  };
}

test("the step stays off while GET /api/pirate-names/mine is not mounted", async () => {
  const h = harness({ mine: () => Promise.reject(new PirateNamesError("not_mounted", 404)) });
  h.step.sync(); await flush();
  assert.equal(h.state().service, "off");
  await h.step.open("required");
  assert.equal(h.state().mode, null);
  assert.equal(needsHandle(h.state()), false);
  assert.equal(canGetHandle(h.state()), false);
});

test("first sign-in offers once with the suggested label; it never reopens by itself", async () => {
  const h = harness({});
  h.step.sync(); await flush(); await flush();
  assert.equal(h.state().mode, "offer");
  assert.equal(h.state().label, "quiet-harbor-4821");
  assert.equal(h.state().phase, "available");
  h.step.close();
  assert.equal(h.state().mode, null);
  assert.equal(h.state().fallback, false);
  h.setOwner(null); h.setOwner("account-a"); await flush(); await flush();
  assert.equal(h.state().mode, null);
});

test("an account with a settled handle gets no offer, gate or profile entry", async () => {
  const h = harness({ mine: async () => fixtureMine(fixtureClaim("tide-pool-1234", "consumed")) });
  h.step.sync(); await flush();
  assert.equal(hasHandle(h.state()), true);
  assert.equal(h.state().mode, null);
  assert.equal(needsHandle(h.state()), false);
  assert.equal(canGetHandle(h.state()), false);
});

test("typing: short is neutral, bad characters and hyphen places are not allowed, quotes decide the rest", async () => {
  const taken = new Set(["nightowl"]);
  const h = harness({ quote: async label => fixtureQuote(label, taken.has(label) ? "name_taken" : undefined) },
    { offered: true });
  h.step.sync(); await flush();
  await h.step.open("profile");
  h.step.input("nightow");
  assert.equal(h.state().phase, "editing");
  h.step.input("Night_Owl");
  assert.deepEqual([h.state().phase, h.state().invalid], ["invalid", "characters"]);
  h.step.input("ab--cdefgh");
  assert.deepEqual([h.state().phase, h.state().invalid], ["invalid", "hyphens"]);
  h.step.input("nightowl");
  assert.equal(h.state().phase, "checking");
  await h.tick();
  assert.equal(h.state().phase, "taken");
  h.step.input("nightowl-7");
  await h.tick();
  assert.equal(h.state().phase, "available");
  assert.equal(labelProblem("night-owl-"), "short");
  assert.equal(labelProblem("-nightowl"), "hyphens");
});

test("a stale quote never overwrites a newer label", async () => {
  let release!: () => void;
  const h = harness({
    quote: label => label === "slowlabel1"
      ? new Promise(done => { release = () => done(fixtureQuote(label, "name_taken")); })
      : Promise.resolve(fixtureQuote(label)),
  }, { offered: true });
  h.step.sync(); await flush();
  await h.step.open("profile");
  h.step.input("slowlabel1"); await h.tick();
  h.step.input("fastlabel1"); await h.tick();
  release(); await flush();
  assert.deepEqual([h.state().label, h.state().phase], ["fastlabel1", "available"]);
});

test("pending is never shown as yours; only consumed reaches done", async () => {
  let settled = false;
  const h = harness({
    claim: async label => fixtureClaim(label, "pending"),
    claimStatus: async () => fixtureClaim("quiet-harbor-4821", settled ? "consumed" : "pending"),
  }, { offered: true });
  h.step.sync(); await flush();
  await h.step.open("profile");
  await h.step.submit();
  assert.equal(h.state().phase, "getting");
  assert.equal(hasHandle(h.state()), false);
  await h.tick();
  assert.equal(h.state().phase, "getting");
  settled = true; await h.tick();
  assert.equal(h.state().phase, "done");
  assert.equal(hasHandle(h.state()), true);
  h.step.close();
  assert.equal(canGetHandle(h.state()), false);
});

test("required: no close until it fails, then the action continues without a handle", async () => {
  const h = harness({ claim: () => Promise.reject(new PirateNamesError("service_unavailable", 503)) },
    { offered: true });
  h.step.sync(); await flush();
  await h.step.open("required");
  h.step.close();
  assert.equal(h.state().mode, "required");
  await h.step.submit();
  assert.equal(h.state().phase, "failed");
  h.step.close();
  assert.equal(h.state().mode, null);
  assert.equal(h.state().fallback, true);
  assert.equal(needsHandle(h.state()), false);
  assert.equal(canGetHandle(h.state()), true); // Profile still offers Claim handle.
});

test("required closes itself when the handle settles; leaving the flow releases it", async () => {
  const h = harness({}, { offered: true });
  h.step.sync(); await flush();
  await h.step.open("required");
  await h.step.submit();
  assert.equal(h.state().mode, null);
  assert.equal(hasHandle(h.state()), true);
  const g = harness({}, { offered: true });
  g.step.sync(); await flush();
  await g.step.open("required");
  g.step.release();
  assert.deepEqual([g.state().mode, g.state().fallback], [null, false]);
});

test("an offer upgrades to required when a public flow starts", async () => {
  const h = harness({});
  h.step.sync(); await flush(); await flush();
  assert.equal(h.state().mode, "offer");
  await h.step.open("required");
  assert.equal(h.state().mode, "required");
});

test("a retry of the same label reuses its idempotency key; taken drops it", async () => {
  let calls: { label: string; key: string }[] = [], fail = true;
  const h = harness({
    claim: async (label, key) => {
      calls.push({ label, key });
      if (fail) throw new PirateNamesError("unavailable", 0);
      return fixtureClaim(label, "consumed");
    },
  }, { offered: true });
  h.step.sync(); await flush();
  await h.step.open("profile");
  await h.step.submit();
  h.step.close();
  await h.step.open("profile");
  fail = false;
  await h.step.submit();
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.key, calls[1]!.key);
  calls = [];
  const t = harness({ claim: async () => { throw new PirateNamesError("name_taken", 409); } }, { offered: true });
  t.step.sync(); await flush();
  await t.step.open("profile");
  await t.step.submit();
  assert.equal(t.state().phase, "taken");
  assert.equal(t.keys(), 1);
});

test("an account change drops late results from the previous account", async () => {
  let release!: () => void, reads = 0;
  const h = harness({
    mine: () => ++reads === 1
      ? new Promise(done => { release = () => done(fixtureMine(fixtureClaim("tide-pool-1234", "consumed"))); })
      : Promise.resolve(fixtureMine()),
  }, { offered: true });
  h.step.sync();
  h.setOwner("account-b");
  release(); await flush();
  assert.equal(h.state().owner, "account-b");
  assert.equal(h.state().claim, null);
});

test("label rule matches the claim service's canonical rule", () => {
  for (const value of ["short77", "UPPERCASE1", "role name1", "-rolemember", "rolemember-",
    "a".repeat(64), "rôle-member", "xn--member"])
    assert.equal(canonicalHandleLabel(value), false, value);
  for (const value of ["role-123", "a".repeat(63), "role--member", "quiet-harbor-4821"])
    assert.equal(canonicalHandleLabel(value), true, value);
});

test("decoders accept the service shapes and refuse a consumed claim without a receipt", () => {
  assert.equal(decodeMine(fixtureMine()).claim, null);
  assert.equal(decodeMine(fixtureMine(fixtureClaim("tide-pool-1234", "pending"))).claim?.state, "pending");
  const { receipt: _, ...bare } = fixtureClaim("tide-pool-1234", "consumed");
  assert.throws(() => decodeClaim(bare));
  assert.throws(() => decodeClaim({ ...fixtureClaim("tide-pool-1234", "pending"), name: "other.pirate" }));
  assert.throws(() => decodeMine({ ...fixtureMine(), schema: "pirate.member-name/1" }));
});

test("HTTP adapter: same-origin paths, CSRF on the claim, exact body, mine 404 means not mounted", async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const replies: Record<string, Response> = {};
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const names = createPirateNamesHttp({
    csrf: () => "fixture-csrf",
    fetch: async (input, init = {}) => {
      const path = String(input);
      calls.push({ path, init });
      return replies[path] ?? json({ error: "not_found" }, 404);
    },
  });
  await assert.rejects(names.mine(), (error: unknown) =>
    error instanceof PirateNamesError && error.code === "not_mounted");
  replies["/api/pirate-names/claims"] = json({ error: "name_taken", message: "taken" }, 409);
  await assert.rejects(names.claim("quiet-harbor-4821", "fixture-idempotency-1"), (error: unknown) =>
    error instanceof PirateNamesError && error.code === "name_taken" && error.status === 409);
  const post = calls.find(call => call.path === "/api/pirate-names/claims")!;
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.credentials, "same-origin");
  assert.equal(new Headers(post.init.headers).get("x-csrf-token"), "fixture-csrf");
  assert.deepEqual(JSON.parse(String(post.init.body)),
    { idempotencyKey: "fixture-idempotency-1", label: "quiet-harbor-4821" });
  replies["/api/pirate-names/quote?label=night-owl-7"] = json(fixtureQuote("night-owl-7"));
  assert.equal((await names.quote("night-owl-7")).eligible, true);
  replies["/api/pirate-names/suggest"] = json({ error: "suggestion_unavailable" }, 503);
  await assert.rejects(names.suggest(), (error: unknown) =>
    error instanceof PirateNamesError && error.code === "suggestion_unavailable");
});

test("a last hyphen is neutral while typing and shows the hyphen rule after the pause", async () => {
  const h = harness({}, { offered: true });
  h.step.sync(); await flush();
  await h.step.open("profile");
  h.step.input("night-owl-");
  assert.deepEqual([h.state().phase, h.state().invalid], ["editing", null]);
  await h.tick();
  assert.deepEqual([h.state().phase, h.state().invalid], ["invalid", "hyphens"]);
  h.step.input("night-owl-7");
  await h.tick();
  assert.equal(h.state().phase, "available");
});

test("an account without a handle reads as User plus six stable characters", () => {
  const id = "0x" + "ab".repeat(32);
  // Pinned literal: the derivation must not drift between releases.
  assert.equal(fallbackUserName(id), "User NXYC7R");
  assert.equal(fallbackUserName(id), fallbackUserName(id));
  assert.match(fallbackUserName("fixture-author-1"), /^User [0-9A-HJKMNP-TV-Z]{6}$/);
  assert.notEqual(fallbackUserName("fixture-author-1"), fallbackUserName("fixture-author-2"));
});

/** The same step on a clock that only moves when told to. */
function timedHarness(names: Partial<PirateNamesPort>) {
  let at = 0, order = 0;
  const due: { at: number; order: number; run: () => void }[] = [];
  const reads: number[] = [];
  const port: PirateNamesPort = {
    mine: async () => fixtureMine(),
    suggest: async () => fixtureSuggestion(),
    quote: async label => fixtureQuote(label),
    claim: async label => fixtureClaim(label, "pending"),
    claimStatus: async () => fixtureClaim("quiet-harbor-4821", "pending"),
    ...names,
  };
  const step = createHandleStep({
    owner: () => "account-a",
    names: { ...port, claimStatus: id => { reads.push(at); return port.claimStatus(id); } },
    newKey: () => "fixture-idempotency", changed: () => {},
    offered: () => true, markOffered: () => {},
    now: () => at,
    setTimer: (run, ms) => { const timer = { at: at + ms, order: order++, run }; due.push(timer); return timer; },
    clearTimer: id => { const i = due.indexOf(id as typeof due[number]); if (i >= 0) due.splice(i, 1); },
  });
  return {
    step, reads, state: () => step.state(),
    async start(mode: "profile" | "required" = "profile") {
      step.sync(); await flush();
      await step.open(mode);
      await step.submit();
      assert.equal(step.state().phase, "getting");
    },
    /** Moves the clock on, running each timer when it falls due. */
    async pass(ms: number) {
      const end = at + ms;
      for (;;) {
        due.sort((a, b) => a.at - b.at || a.order - b.order);
        if (!due.length || due[0]!.at > end) break;
        const next = due.shift()!;
        at = next.at; next.run(); await flush();
      }
      at = end;
    },
  };
}
const MINUTE = 60_000;

test("a claim the chain takes over ten minutes to confirm stays pending, says so, and then is yours", async () => {
  let settled = false;
  const h = timedHarness({
    claimStatus: async () => fixtureClaim("quiet-harbor-4821", settled ? "consumed" : "pending"),
  });
  await h.start();
  await h.pass(20_000);
  assert.equal(h.state().confirming, false);
  for (let minute = 1; minute <= 12; minute++) {
    await h.pass(MINUTE);
    assert.deepEqual([h.state().phase, h.state().confirming], ["getting", true], `after ${minute} minutes`);
    assert.equal(hasHandle(h.state()), false);
  }
  const gaps = h.reads.slice(1).map((time, i) => time - h.reads[i]!);
  assert.deepEqual([...new Set(gaps)], [2000, 5000], "reads start quick and then slow down");
  assert.ok(h.reads.length < 170, `${h.reads.length} reads`);
  settled = true;
  await h.pass(5000);
  assert.deepEqual([h.state().phase, h.state().confirming], ["done", false]);
  assert.equal(hasHandle(h.state()), true);
  const settledReads = h.reads.length;
  await h.pass(MINUTE);
  assert.equal(h.reads.length, settledReads, "a settled claim is not read again");
});

test("a refused claim read fails at once; a passing outage does not, and a lasting one does", async () => {
  for (const status of [400, 401, 403, 404, 409]) {
    const h = timedHarness({ claimStatus: () => Promise.reject(new PirateNamesError("refused", status)) });
    await h.start();
    await h.pass(2000);
    assert.deepEqual([h.state().phase, h.reads.length], ["failed", 1], String(status));
    await h.pass(MINUTE);
    assert.equal(h.reads.length, 1, "it stops asking");
  }
  for (const status of [0, 429, 500, 503]) {
    let down = true, reads = 0;
    const h = timedHarness({
      claimStatus: async () => {
        reads++;
        if (down) throw new PirateNamesError("unavailable", status);
        return fixtureClaim("quiet-harbor-4821", "pending");
      },
    });
    await h.start();
    await h.pass(8000);
    assert.deepEqual([h.state().phase, reads], ["getting", 4], `${status} may pass`);
    down = false;
    await h.pass(4000);
    down = true;
    await h.pass(8000);
    assert.equal(h.state().phase, "getting", "an answer starts the count again");
    await h.pass(MINUTE);
    assert.deepEqual([h.state().phase, h.state().confirming], ["failed", false], `${status} lasting`);
  }
});

test("a claim the chain gives up on fails even after a long confirmation", async () => {
  let state: "pending" | "expired-unconsumed" = "pending";
  const h = timedHarness({ claimStatus: async () => fixtureClaim("quiet-harbor-4821", state) });
  await h.start();
  await h.pass(11 * MINUTE);
  assert.equal(h.state().phase, "getting");
  state = "expired-unconsumed";
  await h.pass(5000);
  assert.deepEqual([h.state().phase, h.state().confirming], ["failed", false]);
});

/** A claim the chain has not settled, read through `mine` as the service would. */
function pendingClaim() {
  let claim: ReturnType<typeof fixtureClaim> | null = null;
  const names = {
    mine: async () => fixtureMine(claim),
    claim: async (label: string) => claim = fixtureClaim(label, "pending"),
    claimStatus: async () => claim!,
  };
  return { names, become(state: "consumed" | "expired-unconsumed") { claim = fixtureClaim("quiet-harbor-4821", state); } };
}

test("a required sheet cannot be left however slow the chain is, and opens the gate only when the handle settles", async () => {
  const claim = pendingClaim(), h = timedHarness(claim.names);
  await h.start("required");
  for (let minute = 0; minute <= 12; minute++) {
    h.step.close();
    assert.deepEqual([h.state().mode, h.state().phase, h.state().fallback, needsHandle(h.state())],
      ["required", "getting", false, true], `after ${minute} minutes`);
    await h.pass(MINUTE);
  }
  assert.equal(h.state().confirming, true);
  claim.become("consumed");
  await h.pass(5000);
  assert.deepEqual([h.state().mode, hasHandle(h.state()), h.state().fallback], [null, true, false]);
});

test("leaving a slow required sheet or its flow never lets a later public action skip the handle", async () => {
  const claim = pendingClaim(), h = timedHarness(claim.names);
  await h.start("required");
  await h.pass(MINUTE);
  h.step.close();
  h.step.release();
  assert.deepEqual([h.state().mode, h.state().fallback, needsHandle(h.state())], [null, false, true]);
  await h.step.open("required");
  assert.deepEqual([h.state().mode, h.state().phase, h.state().confirming], ["required", "getting", true], "the same claim is still confirming");
  h.step.release();
  claim.become("expired-unconsumed");
  await h.pass(5000);
  assert.deepEqual([h.state().fallback, needsHandle(h.state())], [false, true], "an expired claim is still no handle");
});

test("an optional sheet can be left while confirming, which is not a way around the gate", async () => {
  const claim = pendingClaim(), h = timedHarness(claim.names);
  await h.start("profile");
  await h.pass(MINUTE);
  assert.equal(h.state().confirming, true);
  h.step.close();
  assert.deepEqual([h.state().mode, h.state().fallback, needsHandle(h.state())], [null, false, true]);
  await h.step.open("required");
  h.step.close();
  assert.deepEqual([h.state().mode, h.state().phase], ["required", "getting"]);
  h.step.release();
  claim.become("consumed");
  await h.pass(5000);
  assert.deepEqual([h.state().mode, hasHandle(h.state())], [null, true], "the handle arrives with the sheet closed");
});
