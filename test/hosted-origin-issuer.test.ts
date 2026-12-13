import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import type {
  HostedOriginOriginal,
  OriginBinding,
} from "../apps/community-wizard/server/web2-hosted-origin.ts";
import { signRecord, verifyRecord } from "../deploy/linux/installed-records.ts";
import { hashJson } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  createHostedNameVerifier,
  type NameControl,
} from "../services/hosted-name-verifier.ts";
import {
  createHostedOriginIssuer,
  initializeOriginLedger,
} from "../services/hosted-origin-issuer.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import { hostedOriginFixture, roles } from "./fixtures/web2-hosted-origin.ts";

const ens = { kind: "ens", name: "sound.eth" } as const;
const hns = { kind: "hns", name: "sound" } as const;
const signal = new AbortController().signal;

function signer(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const key = privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, key, sign: <T>(body: T) => signRecord(body, trust, key) };
}

async function services(t: TestContext) {
  const f = await hostedOriginFixture(t);
  const directory = join(f.directory, "service");
  await mkdir(directory, { mode: 0o700 });
  const host = signer("host"),
    zone = signer("issuer"),
    names = signer("verifier");
  const sources = { ens: signer("ens"), hns: signer("hns") };
  const scope = {
    zone: "hosted.example",
    policy: f.inputs.policy,
    installation: { id: "test-host", trust: host.trust },
    issuer: zone.trust,
    verifier: names.trust,
    authorities: {
      ens: { ...sources.ens.trust },
      hns: { ...sources.hns.trust },
    },
  };
  const clock = () => f.state.now;
  const faults = { change: {} as Partial<NameControl>, wrongSource: false };
  let issues = 0;
  const verifier = createHostedNameVerifier({
    scope,
    clock,
    sign: names.sign,
    // Simulated independently administered registries. Their answers come
    // from these fixture grants, never from the requested controller.
    async observe({ communityAddress, operationId, nonce }) {
      const kind = communityAddress.kind;
      const record: NameControl = {
        schema: "pirate.name-control/1",
        communityAddress: kind === "ens" ? ens : hns,
        controller: roles.controller,
        operationId,
        nonce,
        active: true,
        observedAt: clock(),
        expiresAt: clock() + 60,
        ...faults.change,
      };
      return (faults.wrongSource ? zone : sources[kind]).sign(record);
    },
  });
  const options = {
    scope,
    clock,
    directory,
    prove: async <T>(body: T) => host.sign(body),
    sign: <T>(body: T) => {
      issues++;
      return zone.sign(body);
    },
  };
  await initializeOriginLedger(directory, scope);
  const issuer = createHostedOriginIssuer(options);
  f.inputs.hostedOrigin = { verifier, issuer };
  await f.restart();
  const original = async (): Promise<HostedOriginOriginal> =>
    (await f.read()).hostedOrigin;
  return {
    f,
    verifier,
    issuer,
    scope,
    options,
    original,
    host,
    names,
    sources,
    faults,
    directory,
    issues: () => issues,
  };
}

for (const address of [ens, hns])
  test(
    address.kind +
      " lost allocation recovers across processes and renewed proof",
    async (t) => {
      const { f, issuer, verifier, scope, original, directory, host, issues } =
        await services(t);
      let committed: HostedOriginOriginal["allocation"] = null;
      f.inputs.hostedOrigin = {
        verifier,
        issuer: {
          ...issuer,
          async allocate(...args) {
            committed = await issuer.allocate(...args);
            throw Error("reply dropped after commit");
          },
        },
      };
      await f.restart();
      await assert.rejects(
        f.prepare(address),
        /web2_origin_issuer_unavailable/,
      );
      assert.equal(f.pins.length, 0);
      const { binding, verification, allocation } = await original();
      assert.equal(allocation, null);
      assert.ok(committed);
      f.state.now += 61;
      await assert.rejects(issuer.allocate(binding, verification, signal));
      const proof = await verifier.verify(binding, signal);
      assert.notEqual(
        proof.body.evidenceDigest,
        verification.body.evidenceDigest,
      );
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(
            new URL("./fixtures/hosted-origin-retry.ts", import.meta.url),
          ),
        ],
        {
          input: serialize({
            scope,
            directory,
            now: f.state.now,
            binding,
            proof,
            key: host.key,
          }),
          timeout: 15000,
        },
      );
      assert.equal(child.status, 0, child.stderr.toString());
      assert.deepEqual(JSON.parse(child.stdout.toString()), committed);
      f.inputs.hostedOrigin = { verifier, issuer };
      await f.restart();
      const view = await f.send("resume-prepare");
      assert.equal(view.enrollmentStep, "approve");
      const recovered = await original();
      assert.ok(recovered.allocation);
      const receipt = verifyRecord(recovered.allocation, scope.issuer);
      assert.deepEqual(recovered.allocation, committed);
      assert.equal(receipt.operationId, hashJson(binding));
      assert.match(receipt.origin, /^https:\/\/[a-z0-9-]+\.hosted\.example$/);
      assert.equal(view.selection?.origin, receipt.origin);
      assert.equal(
        JSON.parse(f.preparations[0]).config.app.origin,
        receipt.origin,
      );
      assert.deepEqual((await f.restart()).selection, view.selection);
      assert.equal(issues(), 1);
    },
  );

test("current namespace authority must attest the exact operation and controller", async (t) => {
  const { f, faults, issues, scope, sources } = await services(t);
  for (const change of [
    { active: false },
    { controller: roles.publisher },
    { communityAddress: hns },
    { communityAddress: { ...ens, name: "other.eth" } },
    { operationId: h("b") },
    { nonce: h("d") },
    { expiresAt: f.state.now },
    { observedAt: f.state.now + 1 },
    { expiresAt: f.state.now + 901 },
  ]) {
    faults.change = change;
    await assert.rejects(f.prepare(ens), /web2_name_verifier_unavailable/);
  }
  faults.change = {};
  faults.wrongSource = true;
  await assert.rejects(f.prepare(ens), /web2_name_verifier_unavailable/);
  faults.wrongSource = false;
  scope.authorities.ens.spki = sources.hns.trust.spki;
  await assert.rejects(
    f.prepare({ ...ens, name: "other.eth" }),
    /web2_name_verifier_unavailable/,
  );
  assert.equal(issues(), 0);
  assert.equal(f.pins.length, 0);
  assert.equal((await f.prepare(ens)).enrollmentStep, "approve");
});

test("issuer independently authenticates proof and existing installation even on retries", async (t) => {
  const { f, options, verifier, issuer, original, issues, names, scope, host } =
    await services(t);
  await f.prepare(hns);
  const { binding, verification, allocation } = await original();
  const renewed = await verifier.verify(binding, signal);
  const alt = signer("host");
  const replaced = {
    ...scope,
    installation: { ...scope.installation, trust: alt.trust },
  };
  for (const changed of [
    { prove: async <T>(c: T) => alt.sign(c) },
    { scope: replaced, prove: async <T>(c: T) => alt.sign(c) },
    { prove: async <T>(c: T) => host.sign({ ...c, nonce: h("1") }) },
  ]) {
    await assert.rejects(
      createHostedOriginIssuer({ ...options, ...changed }).allocate(
        binding,
        renewed,
        signal,
      ),
    );
  }
  assert.throws(() =>
    createHostedOriginIssuer({
      ...options,
      scope: { ...scope, verifier: { ...scope.issuer, keyId: "alias" } },
    }),
  );
  for (const changed of [
    { operationId: h("a") },
    { expiresAt: f.state.now + 901 },
    { verifiedAt: f.state.now + 1 },
    { extra: true },
  ]) {
    await assert.rejects(
      issuer.allocate(
        binding,
        names.sign({ ...verification.body, ...changed }),
        signal,
      ),
    );
  }
  await assert.rejects(
    issuer.allocate(
      binding,
      { ...renewed, signature: verification.signature },
      signal,
    ),
  );
  await assert.rejects(
    issuer.allocate({ ...binding, publisher: a("6") }, renewed, signal),
  );
  await assert.rejects(issuer.allocate(binding, renewed, AbortSignal.abort()));
  await assert.rejects(
    createHostedOriginIssuer({
      ...options,
      prove: async (c) => {
        f.state.now += 60;
        return host.sign(c);
      },
    }).allocate(binding, renewed, signal),
  );
  const fresh = await verifier.verify(binding, signal);
  assert.deepEqual(await issuer.allocate(binding, fresh, signal), allocation);
  assert.equal(issues(), 1);
});

test("one permanent reservation per name, host, installation and community", async (t) => {
  const { f, issuer, original, options, scope, issues, names } =
    await services(t);
  await f.prepare(ens);
  const { binding, allocation, verification } = await original();
  const next: OriginBinding = {
    ...binding,
    communityAddress: hns,
    displayName: hns.name,
    hostInstallationId: "next-host",
    installationId: h("c"),
    communityKey: h("d"),
    communityId: directoryInstanceId(scope.policy.deployment.chainId, h("d")),
  };
  const other = signer("next");
  const second = createHostedOriginIssuer({
    ...options,
    scope: { ...scope, installation: { id: "next-host", trust: other.trust } },
    prove: async (c) => other.sign(c),
  });
  const allocate = (b: OriginBinding) =>
    (b.hostInstallationId === binding.hostInstallationId
      ? issuer
      : second
    ).allocate(
      b,
      names.sign({ ...verification.body, operationId: hashJson(b) }),
      signal,
    );
  for (const changed of [
    { communityAddress: ens },
    { hostInstallationId: binding.hostInstallationId },
    { installationId: binding.installationId },
    { communityKey: binding.communityKey, communityId: binding.communityId },
    { communityId: h("a") },
    { controller: roles.publisher },
    { policyHash: h("a") },
    { zone: "other.example" },
    { issuerKeyHash: "0".repeat(64) },
    { extra: true },
  ]) {
    await assert.rejects(allocate({ ...next, ...changed }));
  }
  const [first, retry] = await Promise.all([allocate(next), allocate(next)]);
  assert.deepEqual(first, retry);
  assert.notEqual(first.body.origin, allocation!.body.origin);
  assert.deepEqual(await allocate(binding), allocation);
  assert.equal(issues(), 2);
});

test("no silent reinitialization or replacement of a damaged original", async (t) => {
  const { f, scope, directory, original, issuer, issues } = await services(t);
  await f.prepare(ens);
  const { binding, verification } = await original();
  await assert.rejects(initializeOriginLedger(directory, scope));
  const path = join(directory, "origins.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("UPDATE reservations SET receipt='{}'");
  } finally {
    db.close();
  }
  await assert.rejects(issuer.allocate(binding, verification, signal));
  await rename(path, path + ".held");
  await assert.rejects(issuer.allocate(binding, verification, signal));
  assert.equal(issues(), 1);
});
