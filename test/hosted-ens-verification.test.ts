import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import {
  encodeIpnsContenthash,
  normalizeEnsName,
  type EnsIpnsAssignment,
} from "../packages/community/ens-ipns.ts";
import { wei } from "../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";
import type { EnsReader, HostedEnsObservation } from "../services/hosted-ens-verification.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

const ipnsName = "k2k4r8jlbiy8gw3it0ymb8l5s4ws7ddidx8hjgdgpoj3cji7m0knh7gn";
const registry = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e" as Address;
const resolver = "0x000000000000000000000000000000000000beef" as Address;
const zero = "0x0000000000000000000000000000000000000000" as Address;

function ensKeys() {
  const pair = generateKeyPairSync("ed25519");
  return {
    trust: { keyId: "pilot-assignment-issuer", spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") } as TrustAnchor,
    privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }),
  };
}
function readerDouble(input: {
  now: () => number;
  contenthash: () => Hex;
  resolver?: () => Address;
  supported?: () => boolean;
  fail?: boolean;
}) {
  const calls: string[] = [];
  const reader: EnsReader = {
    async getChainId() {
      calls.push("chainId");
      if (input.fail) throw Error("rpc down");
      return 1;
    },
    async getBlock() {
      calls.push("block");
      if (input.fail) throw Error("rpc down");
      return {
        number: 12345678n,
        hash: ("0x" + "ab".repeat(32)) as Hex,
        timestamp: BigInt(input.now()),
      };
    },
    async readContract(call) {
      calls.push(`${call.functionName}@${call.blockNumber}`);
      if (input.fail) throw Error("rpc down");
      if (call.functionName === "resolver") return input.resolver?.() ?? resolver;
      if (call.functionName === "supportsInterface") return input.supported?.() ?? true;
      if (call.functionName === "contenthash") return input.contenthash();
      throw Error("unexpected call");
    },
  };
  return { reader, calls };
}
async function proofFor(input: {
  body: { profile: unknown; config: any; uri: string };
  registrar: Address;
  registrarRevision: string;
  clock: number;
  trust: TrustAnchor;
  privateKey: Uint8Array;
  ensName?: string;
  issuedAt?: number;
  hostInstallationId?: string;
}) {
  const plan = prepareWeb2Registration(
    parseWeb2ProfileDocument(input.body.profile),
    input.body.config,
    input.body.uri,
    input.registrar,
    wei(input.registrarRevision),
  );
  const assignment: EnsIpnsAssignment = {
    schema: "pirate.web2-ens-ipns-assignment/1",
    installationId: input.hostInstallationId ?? "pilot-host-installation",
    generation: 1,
    origin: input.body.config.app.origin,
    ipnsName,
    issuedAt: input.issuedAt ?? input.clock,
  };
  const receipt = signRecord(assignment, input.trust, input.privateKey);
  const ens = normalizeEnsName(input.ensName ?? "pilot-test.eth");
  return {
    schema: "pirate.web2-ens-verification-request/1",
    ensName: ens.normalizedName,
    node: ens.node,
    assignmentDigest: hashJson(receipt),
    assignment: receipt,
    hostInstallationId: assignment.installationId,
    installationId: input.body.config.installationId,
    communityId: input.body.config.communityId,
    controller: input.body.config.controller,
    origin: assignment.origin,
    ipnsName,
    expectedContenthash: encodeIpnsContenthash(ipnsName),
    commitment: plan.commitment,
  };
}

test("hosted registrar admits one exact ENS contenthash assignment and rejects changed or reused observations", async (t) => {
  const f = await hostedFixture();
  const artifactDirectory = await mkdtemp(join(tmpdir(), "hosted-ens-proof-"));
  const artifact: Record<string, unknown> = { baseRevision: "bde299f3ec645c435dbd0222d2eb3c945f554d95", liveEnsReadPerformed: false, transactionBroadcastsBefore: 0 };
  try {
    const keys = ensKeys(), expected = encodeIpnsContenthash(ipnsName);
    let observedContenthash = expected;
    const double = readerDouble({ now: () => f.state.clock, contenthash: () => observedContenthash });
    const ensRuntime = {
      ...f.runtime,
      ens: {
        config: {
          registry,
          chainId: 1,
          assignmentTrust: keys.trust,
          maxAssignmentAgeSeconds: 3600,
          maxBlockAgeSeconds: 300,
        },
        reader: double.reader,
      },
    };
    const ensService = createHostedEnrollmentService(ensRuntime);
    const selected = await f.permissionless();
    const proof = await proofFor({
      body: selected.body,
      registrar: f.policy.registrar,
      registrarRevision: f.policy.registrarRevision,
      clock: f.state.clock,
      trust: keys.trust,
      privateKey: keys.privateKey,
    });
    const prepared = await f.prepare({ body: { ...selected.body, ensVerification: proof } }, f.accounts.controller, ensService);
    const rows = await f.db.prepare("SELECT * FROM hosted_ens_proofs WHERE preparation_id=?").bind(prepared.e.id).all();
    assert.equal(rows.results.length, 1);
    const row = rows.results[0] as { node: string; assignment_digest: string; request: string; observation: string };
    assert.equal(row.node, proof.node);
    assert.equal(row.assignment_digest, proof.assignmentDigest);
    assert.equal(row.request, canonical(proof));
    const observation = JSON.parse(row.observation) as HostedEnsObservation;
    assert.equal(observation.resolver, resolver);
    assert.equal(observation.contenthash, expected);
    assert.equal(observation.blockNumber, "12345678");
    assert(double.calls.includes("resolver@12345678"));
    assert(double.calls.includes("supportsInterface@12345678"));
    assert(double.calls.includes("contenthash@12345678"));

    const repeated = await f.post("/prepare", { ...selected.body, ensVerification: proof }, ensService);
    assert.equal(repeated.status, 200, JSON.stringify(repeated));
    assert.equal((await f.db.prepare("SELECT * FROM hosted_preparations").all()).results.length, 1);

    const legacy = await f.prepare(await f.permissionless());
    assert.equal(legacy.e.plan.config.app.origin, "https://community.example");

    const reusedInput = await f.permissionless();
    const reusedProof = await proofFor({
      body: reusedInput.body,
      registrar: f.policy.registrar,
      registrarRevision: f.policy.registrarRevision,
      clock: f.state.clock,
      trust: keys.trust,
      privateKey: keys.privateKey,
      ensName: "other-pilot.eth",
    });
    // Reuse the same signed assignment while binding it to a different community plan.
    reusedProof.assignment = proof.assignment;
    reusedProof.assignmentDigest = proof.assignmentDigest;
    reusedProof.ipnsName = proof.ipnsName;
    reusedProof.expectedContenthash = proof.expectedContenthash;
    reusedProof.origin = proof.origin;
    const reused = await f.post("/prepare", { ...reusedInput.body, ensVerification: reusedProof }, ensService);
    assert.equal(reused.status, 409);
    assert.equal(reused.body.error, "ens_assignment_reused");

    observedContenthash = encodeIpnsContenthash("k2k4r8jm7tsuqhwi19ose56erp48l77uilosswcadlidi3i0qj1ohpfr");
    const changed = await f.post("/redeem", prepared.registrationAuth, ensService);
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error, "ens_contenthash_changed");
    assert.equal(f.state.sendCount, 0);

    const outageReader = readerDouble({ now: () => f.state.clock, contenthash: () => expected, fail: true }).reader;
    const outage = await f.post("/prepare", { ...selected.body, ensVerification: proof }, createHostedEnrollmentService({ ...ensRuntime, ens: { ...ensRuntime.ens, reader: outageReader } }));
    assert.equal(outage.status, 503);
    assert.equal(outage.body.error, "ens_chain_unavailable");

    const unsupportedReader = readerDouble({ now: () => f.state.clock, contenthash: () => expected, supported: () => false }).reader;
    const freshUnsupported = await f.permissionless();
    const unsupportedProof = await proofFor({
      body: freshUnsupported.body,
      registrar: f.policy.registrar,
      registrarRevision: f.policy.registrarRevision,
      clock: f.state.clock,
      trust: keys.trust,
      privateKey: keys.privateKey,
      ensName: "unsupported-pilot.eth",
    });
    const unsupported = await f.post("/prepare", { ...freshUnsupported.body, ensVerification: unsupportedProof }, createHostedEnrollmentService({ ...ensRuntime, ens: { ...ensRuntime.ens, reader: unsupportedReader } }));
    assert.equal(unsupported.status, 409);
    assert.equal(unsupported.body.error, "ens_contenthash_unsupported");

    const staleInput = await f.permissionless();
    const staleProof = await proofFor({
      body: staleInput.body,
      registrar: f.policy.registrar,
      registrarRevision: f.policy.registrarRevision,
      clock: f.state.clock,
      trust: keys.trust,
      privateKey: keys.privateKey,
      ensName: "stale-pilot.eth",
      issuedAt: f.state.clock - 3601,
    });
    const stale = await f.post("/prepare", { ...staleInput.body, ensVerification: staleProof }, ensService);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "ens_assignment_invalid");

    artifact.prepareStatus = 200;
    artifact.repeatStatus = repeated.status;
    artifact.legacyPrepareEnrollmentId = legacy.e.id;
    artifact.reuseError = reused.body.error;
    artifact.changedReadbackError = changed.body.error;
    artifact.outageError = outage.body.error;
    artifact.unsupportedError = unsupported.body.error;
    artifact.staleAssignmentError = stale.body.error;
    artifact.prepareRows = (await f.db.prepare("SELECT * FROM hosted_preparations").all()).results.length;
    artifact.proofRows = (await f.db.prepare("SELECT * FROM hosted_ens_proofs").all()).results.length;
    artifact.transactionBroadcasts = f.state.sendCount;
    artifact.chainReads = double.calls;
    artifact.actorBoundary = "registrar verifier used a local ENS reader double; no public ENS read, hosted redeploy, or transaction broadcast occurred";
    const file = join(artifactDirectory, "hosted-ens-registrar-proof.json");
    await writeFile(file, JSON.stringify(artifact, null, 2), { mode: 0o600 });
    t.diagnostic(file);
  } finally {
    await f.close();
  }
});

test("packaged hosted factory emits ENS configuration and preserves legacy prepare compatibility", async (t) => {
  const keys = ensKeys(), expected = encodeIpnsContenthash(ipnsName);
  const f = await hostedFixture({}, {
    packaged: true,
    ens: { assignmentTrust: keys.trust, contenthash: expected },
  });
  const artifactDirectory = await mkdtemp(join(tmpdir(), "hosted-ens-package-"));
  try {
    assert(f.worker);
    const configuration = f.worker.pkg.profile.configuration as Record<string, unknown> & {
      ens?: Record<string, unknown>;
    };
    assert(configuration.ens, "packaged ENS configuration absent");
    assert.equal(configuration.ens.registry, registry);
    assert.equal(configuration.ens.chainId, 1);
    assert.equal(configuration.ens.rpcUrl, f.proxyUrl + "/ens-rpc");
    assert.deepEqual(configuration.ens.assignmentTrust, keys.trust);
    assert.equal(configuration.ens.maxAssignmentAgeSeconds, 3600);
    assert.equal(configuration.ens.maxBlockAgeSeconds, 300);
    assert.equal((f.worker.pkg.profile.configuration as { schemaContext: unknown }).schemaContext !== undefined, true);

    const selected = await f.permissionless();
    const proof = await proofFor({
      body: selected.body,
      registrar: f.policy.registrar,
      registrarRevision: f.policy.registrarRevision,
      clock: f.state.clock,
      trust: keys.trust,
      privateKey: keys.privateKey,
    });
    const prepared = await f.prepare({ body: { ...selected.body, ensVerification: proof } }, f.accounts.controller);
    const rows = await f.db.prepare("SELECT * FROM hosted_ens_proofs WHERE preparation_id=?").bind(prepared.e.id).all();
    assert.equal(rows.results.length, 1);
    assert(f.state.ensCalls.includes("eth_chainId"));
    assert(f.state.ensCalls.includes("eth_call:0x0178b8bf"));
    assert(f.state.ensCalls.includes("eth_call:0x01ffc9a7"));
    assert(f.state.ensCalls.includes("eth_call:0xbc1c58d1"));

    const legacy = await f.prepare(await f.permissionless());
    assert.equal(legacy.e.plan.config.app.origin, "https://community.example");
    assert.equal((await f.db.prepare("SELECT * FROM hosted_preparations").all()).results.length, 2);
    assert.equal((await f.db.prepare("SELECT * FROM hosted_ens_proofs").all()).results.length, 1);

    const artifact = {
      scope: "packaged hosted worker with a fresh isolated D1 and the current initial schema",
      packageProfile: f.worker.pkg.profile.packageProfile,
      configurationEns: configuration.ens,
      legacyPrepareAccepted: true,
      ensPrepareAccepted: true,
      proofRows: 1,
      preparationRows: 2,
      ensRpcCalls: f.state.ensCalls,
      migrationLedger: (await f.db.prepare("SELECT name,hash FROM __alchemy_migrations ORDER BY id").all()).results,
      liveEnsReadPerformed: false,
      externalD1MigrationDesigned: false,
      actorBoundary: "the packaged worker used a local JSON-RPC ENS double through the real Miniflare outbound transport; no public chain read, deployment, migration of an existing database, or transaction broadcast occurred",
    };
    const file = join(artifactDirectory, "hosted-ens-package-proof.json");
    await writeFile(file, JSON.stringify(artifact, null, 2), { mode: 0o600 });
    t.diagnostic(file);
  } finally {
    await f.close();
  }
});
