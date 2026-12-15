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
import {
  canonicalPublicKeyIdentity,
  signRecord,
  verifyRecord,
} from "../deploy/linux/installed-records.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  createHostedNameVerifier,
  type NameControl,
} from "../services/hosted-name-verifier.ts";
import {
  backupOriginLedger,
  verifyOriginRestore,
  createHostedOriginIssuer,
  initializeOriginLedger,
} from "../services/hosted-origin-issuer.ts";
import {
  ledgerScope,
  originCheckpoint,
} from "../services/hosted-origin-ledger.ts";
import { fixtureCheckpoints } from "./fixtures/origin-checkpoints.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import { hostedOriginFixture, roles } from "./fixtures/web2-hosted-origin.ts";

const ens = { kind: "ens", name: "sound.eth" } as const;
const hns = { kind: "hns", name: "sound" } as const;
const hnsChild = { kind: "hns", name: "radio.sound" } as const;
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
  const faults = {
    change: {} as Record<string, unknown>,
    attestation: {} as Record<string, unknown>,
    rawRecord: null as null | ((query: {
      communityAddress: { kind: "ens" | "hns"; name: string };
      operationId: `0x${string}`;
      nonce: `0x${string}`;
    }) => Record<string, unknown>),
    wrongSource: false,
  };
  let issues = 0;
  const verifier = createHostedNameVerifier({
    scope,
    clock,
    sign: names.sign,
    // Simulated independently administered registries. Their answers come
    // from these fixture grants, never from the requested controller.
    async observe({ communityAddress, operationId, nonce }) {
      const kind = communityAddress.kind;
      const signerForKind = faults.wrongSource ? zone : sources[kind];
      if (faults.rawRecord) {
        return signerForKind.sign(
          faults.rawRecord({ communityAddress, operationId, nonce }) as unknown as NameControl,
        );
      }
      if (kind === "hns" && communityAddress.name.includes(".")) {
        const record = {
          schema: "pirate.hns-child-name-control/1",
          communityAddress: hnsChild,
          controller: roles.controller,
          operationId,
          nonce,
          active: true,
          observedAt: clock(),
          expiresAt: clock() + 60,
          attestation: {
            method: "hns-dnssec-txt",
            dnssecValidated: true,
            txtOwner: `_pirate-control.${hnsChild.name}`,
            txtValue: `pirate-hns-controller=${roles.controller}`,
            ...faults.attestation,
          },
          ...faults.change,
        };
        return signerForKind.sign(record as NameControl);
      }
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
      return signerForKind.sign(record);
    },
  });
  const custody = join(f.directory, "custody.sqlite");
  const checkpoints = fixtureCheckpoints(custody);
  const ledger = await initializeOriginLedger(directory, scope, checkpoints);
  const options = {
    ledger,
    scope,
    clock,
    prove: async <T>(body: T) => host.sign(body),
    sign: <T>(body: T) => {
      issues++;
      return zone.sign(body);
    },
  };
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
    checkpoints,
    custody,
    issues: () => issues,
  };
}

for (const address of [ens, hns])
  test(
    address.kind +
      " lost allocation recovers across processes and renewed proof",
    async (t) => {
      const {
        f,
        issuer,
        verifier,
        scope,
        original,
        directory,
        custody,
        host,
        issues,
      } = await services(t);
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
            custody,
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

for (const address of [ens, hns])
  test(address.kind + " clock advice requires authenticated, bound name evidence", async (t) => {
    const { f, faults, issues, verifier, issuer, names } = await services(t);
    const observedAt = f.state.now + 1;
    const invalid = { status: 409, code: "web2_name_verification_invalid" };
    const skew = { status: 503, code: "web2_name_clock_skew" };
    for (const change of [
      { controller: roles.publisher },
      { operationId: h("b") },
      { expiresAt: observedAt + f.inputs.policy.challengeSeconds + 1 },
    ]) {
      faults.change = { observedAt, ...change };
      await assert.rejects(f.prepare(address), invalid);
    }
    faults.change = { observedAt };
    faults.wrongSource = true;
    await assert.rejects(f.prepare(address), {
      status: 503, code: "web2_name_verifier_unavailable",
    });
    faults.wrongSource = false;
    await assert.rejects(f.prepare(address), skew);

    faults.change = {};
    let wrongBinding = true;
    f.inputs.hostedOrigin = {
      issuer,
      verifier: {
        ...verifier,
        async verify(binding, signal) {
          const { body } = await verifier.verify(binding, signal);
          return names.sign({
            ...body,
            operationId: wrongBinding ? h("b") : body.operationId,
            verifiedAt: observedAt,
          });
        },
      },
    };
    await f.restart();
    await assert.rejects(f.prepare(address), invalid);
    wrongBinding = false;
    await assert.rejects(f.prepare(address), skew);
    assert.equal(issues(), 0);
    assert.equal(f.pins.length, 0);
  });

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
    { observedAt: f.state.now + 1, expiresAt: f.state.now + 1 },
    { expiresAt: f.state.now + 901 },
  ]) {
    faults.change = change;
    await assert.rejects(f.prepare(ens), /web2_name_verification_invalid/);
  }
  faults.change = {};
  faults.wrongSource = true;
  await assert.rejects(f.prepare(ens), /web2_name_verifier_unavailable/);
  faults.wrongSource = false;
  scope.authorities.ens.spki = sources.hns.trust.spki;
  await assert.rejects(
    f.prepare({ ...ens, name: "other.eth" }),
    /web2_name_verification_invalid/,
  );
  assert.equal(issues(), 0);
  assert.equal(f.pins.length, 0);
  assert.equal((await f.prepare(ens)).enrollmentStep, "approve");
});

test("dotted Handshake child names require pinned exact-child DNSSEC TXT attestation", async (t) => {
  const { f, faults, issues } = await services(t);
  const invalid = { status: 409, code: "web2_name_verification_invalid" };

  // Legacy pirate.name-control/1 grants must never be accepted for dotted HNS names.
  faults.rawRecord = ({ operationId, nonce }) => ({
    schema: "pirate.name-control/1",
    communityAddress: hnsChild,
    controller: roles.controller,
    operationId,
    nonce,
    active: true,
    observedAt: f.state.now,
    expiresAt: f.state.now + 60,
  });
  await assert.rejects(f.prepare(hnsChild), invalid);

  // Missing attestation object or extra fields must be refused.
  faults.rawRecord = ({ operationId, nonce }) => ({
    schema: "pirate.hns-child-name-control/1",
    communityAddress: hnsChild,
    controller: roles.controller,
    operationId,
    nonce,
    active: true,
    observedAt: f.state.now,
    expiresAt: f.state.now + 60,
  });
  await assert.rejects(f.prepare(hnsChild), invalid);

  // Child schema must not be accepted for bare HNS names.
  faults.rawRecord = ({ operationId, nonce }) => ({
    schema: "pirate.hns-child-name-control/1",
    communityAddress: hns,
    controller: roles.controller,
    operationId,
    nonce,
    active: true,
    observedAt: f.state.now,
    expiresAt: f.state.now + 60,
    attestation: {
      method: "hns-dnssec-txt",
      dnssecValidated: true,
      txtOwner: "_pirate-control.sound",
      txtValue: `pirate-hns-controller=${roles.controller}`,
    },
  });
  await assert.rejects(f.prepare(hns), invalid);
  faults.rawRecord = null;

  // Reject mere resolution, ._evm, parent-only, unvalidated DNSSEC, wrong owner/value, and extra fields.
  for (const attestation of [
    { method: "hns-resolution" },
    { method: "hns-evm" },
    { dnssecValidated: false },
    { txtOwner: `_evm.${hnsChild.name}` },
    { txtOwner: "_pirate-control.sound" },
    { txtOwner: hnsChild.name },
    { txtOwner: "_pirate-control.club.sound" },
    { txtOwner: `_pirate-control.${hnsChild.name}.` },
    { txtOwner: `_pirate-control.${hnsChild.name.toUpperCase()}` },
    { txtValue: `pirate-hns-controller=${roles.publisher}` },
    { txtValue: roles.controller },
    { txtValue: `pirate-hns-controller=${roles.controller} ` },
    { extra: true },
  ]) {
    faults.attestation = attestation;
    await assert.rejects(f.prepare(hnsChild), invalid);
  }
  faults.attestation = {};

  // Wrong observer key stays unavailable (503).
  faults.wrongSource = true;
  await assert.rejects(f.prepare(hnsChild), {
    status: 503,
    code: "web2_name_verifier_unavailable",
  });
  faults.wrongSource = false;

  assert.equal(issues(), 0);
  assert.equal(f.pins.length, 0);

  // Valid pinned exact-child DNSSEC TXT attestation succeeds without prepending club.
  const prepared = await f.prepare(hnsChild);
  assert.equal(prepared.enrollmentStep, "approve");
  assert.deepEqual(prepared.communityAddress, hnsChild);
  assert.equal(prepared.selection?.name, hnsChild.name);
  assert.equal(issues(), 1);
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
  const { f, scope, directory, original, issuer, issues, checkpoints } =
    await services(t);
  await f.prepare(ens);
  const { binding, verification } = await original();
  await assert.rejects(initializeOriginLedger(directory, scope, checkpoints));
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

test("a committed reservation without independent acknowledgement stays on hold", async (t) => {
  const {
    f,
    checkpoints,
    original,
    issuer,
    issues,
    directory,
    scope,
    options,
  } = await services(t);
  const before = checkpoints.latest(scope.zone);
  checkpoints.advance = () => false;
  await assert.rejects(f.prepare(ens), /web2_origin_issuer_unavailable/);
  const { binding, verification, allocation } = await original();
  assert.equal(allocation, null);
  assert.equal(issues(), 1);
  await assert.rejects(
    issuer.allocate(binding, verification, signal),
    /origin_checkpoint_mismatch/,
  );
  assert.equal(issues(), 1);
  assert.deepEqual(checkpoints.latest(scope.zone), before);
  const dest = join(f.directory, "uncertain");
  await mkdir(dest, { mode: 0o700 });
  await assert.rejects(
    backupOriginLedger(options.ledger, dest),
    /origin_checkpoint_mismatch/,
  );
  await assert.rejects(
    verifyOriginRestore(directory, scope, checkpoints, () => true),
    /origin_checkpoint_mismatch/,
  );
});

test("a lost checkpoint reply recovers the committed receipt without signing again", async (t) => {
  const { f, checkpoints, original, issuer, issues } = await services(t);
  const advance = checkpoints.advance;
  checkpoints.advance = (previous, next) => {
    assert.equal(advance(previous, next), true);
    throw Error("checkpoint reply lost");
  };
  await assert.rejects(f.prepare(hns), /web2_origin_issuer_unavailable/);
  const { binding, verification, allocation } = await original();
  assert.equal(allocation, null);
  assert.equal(issues(), 1);
  const recovered = await issuer.allocate(binding, verification, signal);
  assert.equal(recovered.body.operationId, hashJson(binding));
  assert.equal(issues(), 1);
});

test("restart requires the independent head and prior writer confirmation even on the original", async (t) => {
  const {
    f,
    checkpoints,
    custody,
    directory,
    scope,
    original,
    options,
    issues,
  } = await services(t);
  await f.prepare(ens);
  const { binding, verification, allocation } = await original();
  assert.ok(allocation);
  const stopped = () => true;
  await assert.rejects(
    verifyOriginRestore(directory, scope, undefined!, stopped),
    /origin_checkpoints_required/,
  );
  await assert.rejects(
    verifyOriginRestore(directory, scope, checkpoints, undefined!),
    /origin_prior_writer_not_stopped/,
  );
  await assert.rejects(
    verifyOriginRestore(
      directory,
      scope,
      { ...checkpoints, latest: () => null },
      stopped,
    ),
    /origin_checkpoint_mismatch/,
  );
  for (const changed of [
    { zone: "elsewhere.example" },
    { issuer: signer("issuer").trust },
    { verifier: signer("verifier").trust },
    { issuer: { ...scope.issuer, keyId: "other" } },
  ])
    await assert.rejects(
      verifyOriginRestore(
        directory,
        { ...scope, ...changed },
        checkpoints,
        stopped,
      ),
      /origin_ledger_mismatch/,
    );
  const ledger = await verifyOriginRestore(
    directory,
    scope,
    fixtureCheckpoints(custody),
    stopped,
  );
  const reopened = createHostedOriginIssuer({ ...options, ledger });
  await assert.rejects(reopened.allocate(binding, undefined!, signal));
  assert.deepEqual(
    await reopened.allocate(binding, verification, signal),
    allocation,
  );
  assert.equal(issues(), 1);
});

test("same zone and keys cannot substitute another empty ledger or reset an existing checkpoint", async (t) => {
  const { f, scope, checkpoints, options } = await services(t);
  const other = join(f.directory, "other");
  await mkdir(other, { mode: 0o700 });
  const first = checkpoints.latest(scope.zone);
  assert.ok(first);
  await assert.rejects(
    initializeOriginLedger(other, scope, checkpoints),
    /origin_checkpoint_exists/,
  );
  assert.deepEqual(checkpoints.latest(scope.zone), first);
  const alternate = fixtureCheckpoints(
    join(f.directory, "other-custody.sqlite"),
  );
  await initializeOriginLedger(other, scope, alternate);
  await assert.rejects(
    verifyOriginRestore(other, scope, checkpoints, () => true),
    /origin_checkpoint_mismatch/,
  );
  assert.throws(
    () =>
      createHostedOriginIssuer({ ...options, ledger: { ...options.ledger } }),
    /origin_ledger_not_admitted/,
  );
});

test("backup verification detects changed contents, changed schema and an untracked populated ledger", async (t) => {
  const { f, scope, checkpoints, options } = await services(t);
  await f.prepare(hns);
  for (const [label, sql] of [
    ["row", "UPDATE reservations SET authority='changed'"],
    [
      "schema",
      "CREATE TRIGGER changed AFTER INSERT ON reservations BEGIN DELETE FROM reservations; END",
    ],
    ["legacy", "ALTER TABLE ledger DROP COLUMN ledgerId"],
  ]) {
    const dest = join(f.directory, label);
    await mkdir(dest, { mode: 0o700 });
    await backupOriginLedger(options.ledger, dest);
    const db = new DatabaseSync(join(dest, "origins.sqlite"));
    try {
      db.exec(sql);
      assert.equal(
        db.prepare("PRAGMA integrity_check").get()?.integrity_check,
        "ok",
      );
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM reservations").get()?.n,
        1,
      );
    } finally {
      db.close();
    }
    await assert.rejects(
      verifyOriginRestore(dest, scope, checkpoints, () => true),
    );
    await assert.rejects(
      initializeOriginLedger(
        dest,
        scope,
        fixtureCheckpoints(join(f.directory, label + ".sqlite")),
      ),
      { code: "EEXIST" },
    );
  }
});

test("a positive acknowledgement without independent readback cannot release a receipt", async (t) => {
  const { f, checkpoints, original, issues } = await services(t);
  checkpoints.advance = () => true;
  await assert.rejects(f.prepare(ens), /web2_origin_issuer_unavailable/);
  assert.equal((await original()).allocation, null);
  assert.equal(issues(), 1);
});

test("an admitted operation-derived origin replays its original signed receipt", async (t) => {
  const {
    f,
    scope,
    directory,
    options,
    issuer,
    original,
    checkpoints,
    issues,
  } = await services(t);
  f.inputs.hostedOrigin!.issuer = {
    ...issuer,
    async allocate() {
      throw Error("offline");
    },
  };
  await f.restart();
  await assert.rejects(f.prepare(hns), /web2_origin_issuer_unavailable/);
  const { binding, verification } = await original();
  const operationId = hashJson(binding);
  const authority = canonicalPublicKeyIdentity(scope.installation.trust);
  const label = hashJson({ operationId, authority }).slice(2, 42);
  const origin = "https://c-" + label + "." + scope.zone;
  const receipt = options.sign({
    schema: "pirate.allocated-community-origin/1",
    operationId,
    origin,
  });
  // Simulate a reconciled historical receipt with independently retained custody.
  const db = new DatabaseSync(join(directory, "origins.sqlite"));
  try {
    const before = checkpoints.latest(scope.zone);
    db.prepare("INSERT INTO reservations VALUES (?,?,?,?,?,?,?,?,?)").run(
      operationId,
      canonical(binding),
      canonical(binding.communityAddress),
      binding.hostInstallationId,
      binding.installationId,
      binding.communityKey,
      origin,
      authority,
      canonical(receipt),
    );
    assert(
      checkpoints.advance(before, originCheckpoint(db, ledgerScope(scope))),
    );
  } finally {
    db.close();
  }
  assert.deepEqual(
    await issuer.allocate(binding, verification, signal),
    receipt,
  );
  assert.equal(issues(), 1);
});
