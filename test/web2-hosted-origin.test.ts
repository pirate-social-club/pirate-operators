import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { createWizardServer } from "../apps/community-wizard/server/http.ts";
import { createWeb2WizardClient } from "../apps/community-wizard/src/web2-api.ts";
import { createWeb2DnsSetup } from "../apps/community-wizard/server/web2-dns-setup.ts";
import { jpeg } from "./fixtures/community-image.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import {
  hostedOriginFixture,
  roles,
  origin,
} from "./fixtures/web2-hosted-origin.ts";

const ens = { kind: "ens", name: "sound.eth" };
const hns = { kind: "hns", name: "sound" };

for (const communityAddress of [ens, hns])
  test(
    communityAddress.kind +
      " alone reaches enrollment and the installation draft at one HTTPS origin",
    async (t) => {
      const f = await hostedOriginFixture(t);
      const prepared = await f.prepare(communityAddress);
      assert.equal(prepared.dns, null);
      assert.deepEqual(prepared.communityAddress, communityAddress);
      assert.equal(prepared.selection?.name, communityAddress.name);
      assert.equal(prepared.selection?.origin, origin);
      assert.equal(prepared.enrollmentStep, "approve");
      const binding = f.attempts[0];
      assert.equal(binding.controller, roles.controller);
      assert.equal(binding.publisher, roles.publisher);
      assert.equal(binding.hostInstallationId, "test-host");
      assert.deepEqual(binding.communityAddress, communityAddress);
      assert.equal(binding.installationId, prepared.selection?.installationId);
      assert.equal(binding.communityId, prepared.selection?.communityId);
      const { message } = prepared.challenge as {
        message: Record<string, unknown>;
      };
      assert.equal(message.origin, origin);
      assert.equal(message.controller, roles.controller);
      assert.equal(message.installationId, binding.installationId);
      const body = JSON.parse(f.preparations[0]);
      assert.equal(body.config.app.origin, origin);
      assert.equal(body.config.feed.endpoint, origin + "/api/feed");
      assert.equal(body.profile.installationId, binding.installationId);
      assert.equal(JSON.stringify(prepared).includes("evidenceDigest"), false);
      assert.deepEqual((await f.restart()).selection, prepared.selection);
      await f.send("authorize", { signature: "0x01" });
      f.state.now += 61;
      f.state.expired = true;
      await assert.rejects(
        f.send("installation-prepare"),
        /web2_name_verification_invalid/,
      );
      assert.equal(f.drafts.length, 0);
      f.state.expired = false;
      await assert.rejects(
        f.send("installation-prepare"),
        /stop before host effects/,
      );
      assert.equal(f.drafts[0].deployment.origin, origin);
      assert.equal(
        f.drafts[0].configuration.installationId,
        binding.installationId,
      );
      assert.equal(f.attempts.length, 1);
    },
  );

test("a named reservation retains the approved display name and images through an interrupted allocation", async (t) => {
  const f = await hostedOriginFixture(t);
  const identity = { name: "Community studio", images: { publish: true, avatar: jpeg, cover: jpeg } };
  await f.send("identity-save", identity);
  f.state.dropAllocation = true;
  await assert.rejects(f.prepare(hns), /web2_origin_issuer_unavailable/);
  const saved = await f.read();
  await writeFile(f.journal, JSON.stringify({ ...saved, identity: { ...identity, name: "Other studio" } }));
  await assert.rejects(f.open(), /web2_original_unreadable/);
  await writeFile(f.journal, JSON.stringify(saved));
  await f.restart();
  await assert.rejects(f.send("identity-save", { name: "Other studio" }), /web2_original_selection_changed/);
  f.state.dropAllocation = false;
  const view = await f.send("resume-prepare");
  assert.equal(view.selection?.name, identity.name);
  assert.equal(view.selection?.origin, origin);
  assert.deepEqual(view.communityAddress, hns);
  assert.deepEqual(f.attempts[1], f.attempts[0]);
  assert.ok(!f.preparations[0].includes(jpeg));
  await f.send("authorize", { signature: "0x01" });
  await assert.rejects(f.send("installation-prepare"), /stop before host effects/);
  assert.deepEqual(f.drafts[0].images, identity.images);
  assert.equal(f.drafts[0].name, identity.name);
});

test("lost allocation then lost prepare recover one identity without switching address, controller or host", async (t) => {
  const f = await hostedOriginFixture(t);
  f.state.dropAllocation = true;
  await assert.rejects(f.prepare(ens), /web2_origin_issuer_unavailable/);
  assert.equal(f.pins.length, 0);
  const pending = await f.restart();
  const saved = await f.read();
  const incomplete = structuredClone(saved);
  delete incomplete.hostedOrigin;
  await writeFile(f.journal, JSON.stringify(incomplete));
  await assert.rejects(f.open(), /web2_original_unreadable/);
  await writeFile(f.journal, JSON.stringify(saved));
  assert.equal(pending.selection, null);
  assert.deepEqual(pending.communityAddress, ens);
  await assert.rejects(f.prepare(hns), /web2_original_selection_changed/);
  await assert.rejects(f.prepare(), /web2_original_selection_changed/);
  await assert.rejects(
    f.prepare(ens, { controller: a("7") }),
    /web2_original_selection_changed/,
  );
  f.inputs.hostInstallationId = "other-host";
  await assert.rejects(f.open(), /web2_original_unreadable/);
  f.inputs.hostInstallationId = "test-host";
  f.state.dropAllocation = false;
  f.state.dropPrepare = true;
  const lost = await f.send("resume-prepare");
  assert.equal(lost.phase, "unknown");
  assert.equal(f.attempts.length, 2);
  assert.deepEqual(f.attempts[1], f.attempts[0]);
  await f.restart();
  f.state.dropPrepare = false;
  f.state.origin = "https://different.hosted.example";
  const retry = await f.send("resume-prepare");
  assert.equal(retry.enrollmentStep, "approve");
  assert.deepEqual(retry.selection, lost.selection);
  assert.equal(retry.selection?.origin, origin);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.pins.length, 2);
  assert.equal(f.pins[0], f.pins[1]);
  assert.equal(f.preparations[0], f.preparations[1]);
});

test("closed request, issuer, control attestation and allocation scope before pinning", async (t) => {
  const f = await hostedOriginFixture(t);
  const ports = f.inputs.hostedOrigin;
  delete f.inputs.hostedOrigin;
  assert.deepEqual((await f.restart()).supportedCommunityAddresses, []);
  await assert.rejects(f.prepare(ens), /web2_origin_issuer_unavailable/);
  f.inputs.hostedOrigin = ports;
  await f.restart();
  for (const invalid of [
    { ...hns, name: "club.sound" },
    { ...ens, name: "sound.eth.limo" },
    { ...ens, origin },
    { ...ens, verified: true },
    { kind: "dns", name: "sound" },
  ])
    await assert.rejects(f.prepare(invalid));
  await assert.rejects(f.prepare(ens, { origin }));
  for (const key of ["invalidName", "expired", "forged"] as const) {
    f.state[key] = true;
    await assert.rejects(f.prepare(ens), /web2_name_verification_invalid/);
    f.state[key] = false;
  }
  assert.equal(f.attempts.length, 0);
  f.state.wrongAllocation = true;
  await assert.rejects(f.prepare(ens), /web2_origin_allocation_invalid/);
  f.state.wrongAllocation = false;
  for (const invalid of [
    "http://site.hosted.example",
    "https://site.hosted.example.invalid",
    origin + "/api",
    "https://sound.eth.limo",
    "https://hosted.example",
    origin + ":444",
  ]) {
    f.state.origin = invalid;
    await assert.rejects(f.prepare(ens), /web2_origin_allocation_invalid/);
  }
  assert.equal(f.pins.length, 0);
  assert.equal(f.preparations.length, 0);
});

test("restart refuses altered signed evidence, missing binding, trust drift and absent issuer", async (t) => {
  const f = await hostedOriginFixture(t);
  await f.prepare(hns);
  const original = await f.read();
  for (const change of [
    (v: typeof original) => delete v.hostedOrigin,
    (v: typeof original) =>
      (v.hostedOrigin.binding.hostInstallationId = "changed"),
    (v: typeof original) =>
      (v.hostedOrigin.verification.body.evidenceDigest = h("d")),
    (v: typeof original) =>
      (v.hostedOrigin.allocation.body.origin = "https://other.hosted.example"),
  ]) {
    const altered = structuredClone(original);
    change(altered);
    await writeFile(f.journal, JSON.stringify(altered));
    await assert.rejects(f.open(), /web2_original_unreadable/);
  }
  await writeFile(f.journal, JSON.stringify(original));
  f.inputs.hostedOrigin!.issuer.trust = f.inputs.hostedOrigin!.verifier.trust;
  await assert.rejects(f.open(), /web2_original_unreadable/);
  delete f.inputs.hostedOrigin;
  await assert.rejects(
    f.open(),
    /web2_original_unreadable|web2_origin_issuer_unavailable/,
  );
});

test("ordinary HTTPS still needs DNS control and never requests a hosted allocation", async (t) => {
  const f = await hostedOriginFixture(t);
  let answer = "";
  const dns = await createWeb2DnsSetup({
    directory: f.directory,
    resolver: {
      resolveTxt: async () => [[answer]],
      resolve4: async () => [],
      resolve6: async () => [],
    },
  });
  f.inputs.dns = dns;
  await f.restart();
  await dns.select({ name: "Audio", hostname: "audio.example" });
  await assert.rejects(f.prepare(), /web2_dns_control_required/);
  answer = dns.snapshot().challenge!.value;
  await dns.check();
  for (const alternative of [ens, hns]) {
    await assert.rejects(f.prepare(alternative), /web2_verified_domain_selected/);
    assert.equal(f.attempts.length, 0);
    assert.equal(f.preparations.length, 0);
    assert.equal(f.pins.length, 0);
  }
  const original = { hostname: "audio.example", challenge: answer };
  await assert.rejects(
    f.send("dns-clear", { ...original, challenge: "stale" }),
    /web2_revision_changed/,
  );
  assert.equal((await f.restart()).dns?.verifiedHostname, original.hostname);
  const ordinary = await f.prepare();
  await assert.rejects(f.send("dns-clear", original), /web2_original_selection_changed/);
  assert.equal(ordinary.selection?.origin, "https://audio.example");
  assert.equal(ordinary.communityAddress, null);
  await f.restart();
  await assert.rejects(f.prepare(ens), /web2_original_selection_changed/);
  assert.deepEqual(
    (await f.send("resume-prepare")).selection,
    ordinary.selection,
  );
  assert.equal(f.attempts.length, 0);
});

test("Wizard client and mounted HTTP handler advertise and enforce only configured modes", async (t) => {
  const f = await hostedOriginFixture(t);
  f.inputs.hostedOrigin!.verifier.kinds = ["hns"];
  f.inputs.preassignedCommunityKey = h("9");
  const checked: string[] = [];
  f.inputs.checkCommunityUnregistered = async (id) => {
    checked.push(id);
  };
  const setup = await f.open();
  const gates: string[] = [];
  const server = createWizardServer(
    undefined,
    f.directory,
    { infisical: false, cloudflare: false },
    {
      web2: setup,
      authorizeWeb2: async (_, action) => {
        gates.push(action);
      },
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const target = server.address();
  assert(target && typeof target !== "string");
  const local = "http://127.0.0.1:" + target.port;
  const client = createWeb2WizardClient(async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", local);
    return fetch(new URL(String(path), local), { ...init, headers });
  });
  const initial = await client.state();
  assert.deepEqual(initial.view.supportedCommunityAddresses, ["hns"]);
  await assert.rejects(
    client.send("prepare", { ...roles, communityAddress: ens }, initial),
    { code: "web2_name_verifier_unavailable" },
  );
  assert.equal(f.attempts.length, 0);
  assert.deepEqual(checked, []);
  const prepared = await client.send(
    "prepare",
    { ...roles, communityAddress: hns },
    await client.state(),
  );
  assert.equal(prepared.view.enrollmentStep, "approve");
  assert.equal(prepared.view.selection?.origin, origin);
  assert.equal(f.attempts[0].communityKey, h("9"));
  assert.deepEqual(checked, [prepared.view.selection?.communityId]);
  assert.deepEqual(gates, ["read", "write", "read", "write"]);
});

test("a definitive reservation conflict releases the unallocated choice across restart", async (t) => {
  const f = await hostedOriginFixture(t);
  await f.send("identity-save", { name: "Listening room" });
  f.state.reserved = true;
  await assert.rejects(f.prepare(hns), /web2_origin_already_reserved/);
  const next = await f.restart();
  assert.equal(next.communityAddress, null);
  assert.equal(next.selection, null);
  assert.equal(next.identity?.name, "Listening room");
  assert.equal(f.pins.length, 0);
  assert.equal(f.preparations.length, 0);
  f.state.reserved = false;
  assert.equal((await f.prepare(ens)).selection?.origin, origin);
});

test("a persisted DNS challenge verifies the next day and rotates at the original seven-day deadline", async (t) => {
  const f = await hostedOriginFixture(t);
  let now = f.state.now * 1000;
  let published = "";
  let reads = 0;
  const open = () => createWeb2DnsSetup({
    directory: f.directory,
    now: () => now,
    resolver: {
      resolveTxt: async () => { reads++; return [[published]]; },
      resolve4: async () => [],
      resolve6: async () => [],
    },
  });
  const dns = await open();
  const first = await dns.select({ name: "Audio", hostname: "audio.example" });
  const challenge = first.challenge!;
  assert.equal(challenge.expiresAt, now + 7 * 86_400_000);
  published = challenge.value;
  now += 86_400_000;
  const resumed = await open();
  assert.deepEqual(resumed.snapshot().challenge, challenge);
  assert.equal((await resumed.check()).control, "verified");
  assert.equal(reads, 1);
  now = challenge.expiresAt;
  const expired = await (await open()).check();
  assert.equal(expired.control, "expired");
  assert.equal(expired.verifiedHostname, null);
  assert.notEqual(expired.challenge!.value, published);
  assert.equal(reads, 1);
});

test("hosted enrollment receives a full minute for the original request", async (t) => {
  const f = await hostedOriginFixture(t);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = new Map<AbortSignal, number>();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const signal = timeout(ms);
    deadlines.set(signal, ms);
    return signal;
  });
  const transport = f.inputs.transport!;
  const budgets: (number | undefined)[] = [];
  f.inputs.transport = async (url, init) => {
    if (new URL(String(url)).pathname === "/prepare") budgets.push(deadlines.get(init!.signal!));
    return transport(url, init);
  };
  await f.restart();
  await f.prepare(ens);
  assert.deepEqual(budgets, [60_000]);
});

test("only an explicit switch before enrollment frees the choice of a hosted address", async (t) => {
  const f = await hostedOriginFixture(t);
  const openDns = () => createWeb2DnsSetup({
    directory: f.directory,
    resolver: {
      resolveTxt: async () => [[f.inputs.dns!.snapshot().challenge!.value]],
      resolve4: async () => [],
      resolve6: async () => [],
    },
  });
  f.inputs.dns = await openDns();
  await f.restart();
  await f.send("identity-save", { name: "Audio" });
  const hostname = "audio.example";
  await f.send("dns-select", { name: "Audio", hostname });
  const checked = await f.send("dns-check");
  const previous = { hostname, challenge: checked.dns!.challenge!.value };
  await f.send("dns-clear", previous);
  f.inputs.dns = await openDns();
  const reopened = await f.restart();
  assert.equal(reopened.dns?.selection, null);
  assert.equal(reopened.dns?.control, "unstarted");
  assert.equal(reopened.identity?.name, "Audio");
  await f.send("dns-select", { name: "Audio", hostname });
  const fresh = await f.send("dns-check");
  assert.notEqual(fresh.dns?.challenge?.value, previous.challenge);
  await assert.rejects(f.send("dns-clear", previous), /web2_revision_changed/);
  await f.send("dns-clear", { hostname, challenge: fresh.dns!.challenge!.value });
  const chosen = await f.prepare(hns);
  assert.equal(chosen.selection?.origin, origin);
  assert.equal(f.attempts.length, 1);
  await assert.rejects(f.send("dns-select", { name: "Audio", hostname }), /web2_original_selection_changed/);
  assert.deepEqual((await f.restart()).selection, chosen.selection);
});

test("named install pins the signed Linux origin before enrollment and on reopen", async (t) => {
  const f = await hostedOriginFixture(t);
  f.inputs.hostedOrigin!.expectedOrigin = origin;
  await f.restart();
  const sibling = "https://other.hosted.example";
  f.state.origin = sibling;
  // A late adapter mutation cannot override the preselected Linux policy.
  f.inputs.hostedOrigin!.expectedOrigin = sibling;
  await assert.rejects(f.prepare(ens), /web2_origin_allocation_invalid/);
  assert.equal((await f.read()).hostedOrigin.allocation, null);
  assert.deepEqual(f.pins, []);
  assert.deepEqual(f.preparations, []);
  f.state.origin = origin;
  const recovered = await f.send("resume-prepare");
  assert.equal(recovered.selection?.origin, origin);
  await assert.rejects(f.restart(), /web2_original_unreadable/);
  f.inputs.hostedOrigin!.expectedOrigin = origin;
  assert.deepEqual((await f.restart()).selection, recovered.selection);
});

test("an origin outside the hosted zone is refused before reserving a name", async (t) => {
  const f = await hostedOriginFixture(t);
  for (const value of [
    "https://wrong.example",
    "https://hosted.example",
    "https://child.extra.hosted.example",
    "https://child.hosted.example:8443",
  ]) {
    f.inputs.hostedOrigin!.expectedOrigin = value;
    const view = await f.restart();
    assert.deepEqual(view.supportedCommunityAddresses, []);
    await assert.rejects(f.prepare(hns), /web2_origin_zone_invalid/);
    assert.equal(f.attempts.length, 0);
    assert.equal(f.preparations.length, 0);
  }
});
