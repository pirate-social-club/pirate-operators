import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { a } from "../../../test/fixtures/web2-directory.ts";
import { hostedOriginFixture, roles } from "../../../test/fixtures/web2-hosted-origin.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";

const primary = { hostnameMode: "hns-primary", hostname: "audio.example" } as const;
const unavailable = { code: "hns_primary_trust_unavailable", status: 503 };
const changed = { code: "web2_original_selection_changed" };

test("explicit primary intent stops before host checks, reservation or journal writes, including after reopen", async (t) => {
  const f = await hostedOriginFixture(t);
  const identity = await f.send("identity-save", { name: "Studio" });
  const saved = await readFile(f.journal);
  const effects: string[] = [];
  f.inputs.controller = roles.controller;
  f.inputs.publishingDelivery = async () => { effects.push("delivery"); return "waiting"; };
  f.inputs.installation!.stateWriterConflicts = async () => { effects.push("host"); return []; };
  f.inputs.hostedOrigin!.verifier.verify = async () => { effects.push("verifier"); throw Error(); };
  f.inputs.publisherProof!.signEnrollment = async () => { effects.push("signature"); throw Error(); };
  const setup = await f.open();
  const prepare = (fields: object) =>
    setup.sendWithTime("prepare", { revision: identity.revision, ...roles, ...fields });

  await assert.rejects(prepare(primary), unavailable);
  for (const hostname of [
    "audio", "sub.audio.example", "Audio.example", "audio.example.", " audio.example",
    "audio.localhost", "audio.123", "audio.0xff", "ab--cd.example", "audio.example:443",
  ]) await assert.rejects(prepare({ ...primary, hostname }), { code: "hns_primary_selection_invalid" });
  for (const fields of [
    { hostnameMode: primary.hostname }, { hostname: primary.hostname },
    { ...primary, hostnameMode: "dns" }, { ...primary, verified: true },
    { ...primary, origin: "https://other.example" }, { ...primary, communityKey: "other" },
    { ...primary, name: "Other" }, { ...primary, hostInstallationId: "other" },
    { ...primary, hnsHostname: "other.example" }, { ...primary, ensName: "audio.eth", live: true },
    { ...primary, communityAddress: { kind: "hns", name: "example" } },
  ]) await assert.rejects(prepare(fields));
  await assert.rejects(prepare({ ...primary, controller: a("7") }), { code: "web2_controller_not_selected" });
  await assert.rejects(prepare({ ...primary, publisher: a("7") }), { code: "web2_server_publisher_changed" });
  await assert.rejects(prepare({ ...primary, noticeAccepted: false }), { code: "pilot_notice_required" });
  await assert.rejects(setup.send("resume-prepare", { revision: identity.revision, ...primary }), /invalid_fields/);
  const reopened = await f.open();
  assert.equal(reopened.snapshot().selection, null);
  assert.equal(reopened.snapshot().revision, identity.revision);
  await assert.rejects(reopened.send("prepare", { revision: identity.revision, ...roles, ...primary }), unavailable);
  assert.deepEqual(await readFile(f.journal), saved);
  assert.deepEqual(effects, []);
  assert.deepEqual([f.attempts, f.pins, f.preparations, f.drafts], [[], [], [], []]);
});

test("a verified ordinary hostname neither supplies nor supersedes the host choice", async (t) => {
  const f = await hostedOriginFixture(t);
  let answer = "";
  const dns = await createWeb2DnsSetup({
    directory: f.directory, hostname: primary.hostname,
    resolver: { resolveTxt: async () => [[answer]], resolve4: async () => [], resolve6: async () => [] },
  });
  const host = { hostedOrigin: undefined, dns, primaryChoice: primary };
  const setup = await f.open(host);
  const selected = await setup.send("dns-select", { revision: setup.snapshot().revision, name: "Studio", hostname: primary.hostname });
  answer = dns.snapshot().challenge!.value;
  const verified = await setup.send("dns-check", { revision: selected.revision });
  assert.equal(verified.dns?.verifiedHostname, primary.hostname);
  assert("primaryChoice" in verified);
  assert.deepEqual(verified.primaryChoice, primary);
  const reopened = await f.open(host);
  const request = { revision: verified.revision, ...roles };
  await assert.rejects(reopened.sendWithTime("prepare", request), changed);
  await assert.rejects(reopened.sendWithTime("prepare", { ...request, ...primary }), unavailable);
  assert.equal(f.preparations.length, 0);
  assert.equal(Object.hasOwn((await f.open({ dns })).snapshot(), "primaryChoice"), false);
});

test("the host choice cannot be omitted or switched before prepare or resume", async (t) => {
  const f = await hostedOriginFixture(t);
  const { revision } = await f.send("identity-save", { name: "Studio" });
  const saved = await readFile(f.journal);
  const effects: string[] = [];
  f.inputs.publishingDelivery = async () => { effects.push("delivery"); return "waiting"; };
  f.inputs.installation!.stateWriterConflicts = async () => { effects.push("host"); return []; };
  const host = { hostedOrigin: undefined, primaryChoice: primary };
  const setup = await f.open(host);
  const prepare = (fields: object) => setup.sendWithTime("prepare", { revision, ...roles, ...fields });
  await assert.rejects(prepare({}), changed);
  await assert.rejects(prepare({ communityAddress: { kind: "hns", name: "sound" } }), changed);
  await assert.rejects(prepare({ ...primary, hostname: "other.example" }), changed);
  await assert.rejects(prepare({ hostname: primary.hostname }), /invalid_fields/);
  await assert.rejects(prepare({ hostnameMode: primary.hostnameMode }), /invalid_fields/);
  await assert.rejects(prepare({ ...primary, hostnameMode: "dns" }), /hns_primary_selection_invalid/);
  await assert.rejects(setup.sendWithTime("resume-prepare", { revision }), changed);
  await assert.rejects(prepare(primary), unavailable);
  await assert.rejects(f.open({ ...host, handshake: { hostname: "redirect.example", records: [] } }), changed);
  await assert.rejects(f.open({ ...host, hostedOrigin: f.inputs.hostedOrigin }), changed);
  assert.deepEqual(effects, []);
  assert.deepEqual(await readFile(f.journal), saved);
  assert.deepEqual([f.attempts, f.pins, f.preparations, f.drafts], [[], [], [], []]);
});

test("verified DNS for the same host cannot prove a primary or change an ordinary selection on recovery", async (t) => {
  const f = await hostedOriginFixture(t);
  let answer = "";
  const dns = await createWeb2DnsSetup({
    directory: f.directory, hostname: primary.hostname,
    resolver: { resolveTxt: async () => [[answer]], resolve4: async () => [], resolve6: async () => [] },
  });
  f.inputs.dns = dns;
  await f.restart();
  const dnsFile = join(f.directory, "web2-dns-original.json");
  const empty = await readFile(dnsFile);
  await assert.rejects(f.send("dns-select", { name: "Studio", ...primary }), /invalid_fields/);
  assert.deepEqual(await readFile(dnsFile), empty);
  await assert.rejects(f.prepare(undefined, { ...primary, hostname: "other.example" }), changed);
  await f.send("dns-select", { name: "Studio", hostname: primary.hostname });
  answer = dns.snapshot().challenge!.value;
  assert.equal((await f.send("dns-check")).dns?.verifiedHostname, primary.hostname);
  const proof = await readFile(dnsFile);
  await assert.rejects(f.prepare(undefined, primary), unavailable);
  assert.deepEqual(await readFile(dnsFile), proof);
  assert.equal(f.preparations.length, 0);
  f.inputs.handshake = { hostname: "redirect.example", records: [] };
  await f.restart();
  await assert.rejects(f.prepare(undefined, primary), changed);
  const ordinary = await f.prepare();
  assert.equal(Object.hasOwn(ordinary, "primaryChoice"), false);
  assert.equal(ordinary.handshake?.hostname, "redirect.example");
  assert.equal(ordinary.selection?.origin, "https://audio.example");
  const saved = await readFile(f.journal);
  delete f.inputs.handshake;
  // Even a matching URL in the saved ordinary request carries no primary mode.
  let reads = 0;
  const publisher = f.inputs.publisherProof!;
  for (const hostname of [primary.hostname, "other.example"]) {
    const host = {
      hostedOrigin: undefined, dns: undefined, primaryChoice: { ...primary, hostname },
      publisherProof: { ...publisher, selected: async () => { reads++; return publisher.selected(); } },
    };
    await assert.rejects(f.open(host), changed);
  }
  assert.equal(reads, 0);
  assert.deepEqual(await readFile(f.journal), saved);
  await f.restart();
  await assert.rejects(f.prepare(undefined, primary), changed);
  await assert.rejects(f.send("resume-prepare", primary), /invalid_fields/);
  assert.deepEqual(await readFile(f.journal), saved);
  assert.deepEqual((await f.send("resume-prepare")).selection, ordinary.selection);
  assert.equal(f.attempts.length, 0);
});

test("a pinned hosted origin cannot be replaced by a primary and still requires its own verifier", async (t) => {
  const f = await hostedOriginFixture(t);
  let checks = 0;
  f.inputs.hostedOrigin!.expectedOrigin = "https://site.hosted.example";
  f.inputs.hostedOrigin!.verifier.verify = async () => { checks++; throw Error(); };
  await f.restart();
  await assert.rejects(f.prepare(undefined, primary), changed);
  assert.equal(checks, 0);
  await assert.rejects(f.prepare({ kind: "hns", name: "sound" }), /web2_name_verifier_unavailable/);
  assert.equal(checks, 1);
  assert.equal(f.attempts.length, 0);
});

test("ordinary setup has no server reapproval action", async t => {
  const f = await hostedOriginFixture(t);
  const ordinary = await f.open();
  assert(!Object.hasOwn(ordinary.snapshot(), "primaryRecheck"));
  await assert.rejects(ordinary.send("primary-recheck", {
    revision: ordinary.snapshot().revision, controllerSignature: "0x12", nonce: "0x" + "a".repeat(64),
  }));
  assert.deepEqual(f.preparations, []);
});
