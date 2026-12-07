import test from "node:test";
import assert from "node:assert/strict";
import { keccak256 } from "viem";
import { canonical } from "../packages/community/common.ts";
import { web2DirectoryFixture, a } from "./fixtures/web2-directory.ts";
import { memoryIpfsCache } from "../packages/community/ipfs.ts";
import {
  readWeb2Community,
  evaluateWeb2Eligibility,
} from "../packages/community/web2-directory-reader.ts";

// Failure cases: swapped proof-type responses, stale accepted generations,
// observations at/before the cutoff, first-proof generation zero, mutable
// authority facts changing a retained snapshot, and fresh recovery extending
// the safe-block clock or restoring listing. The RPC facts are independent;
// Forge tests own the actual invalidation and pending-transaction transitions.

test("V3 snapshots pin independent current and accepted proof generations at the safe block", async () => {
  const f = await web2DirectoryFixture();
  f.authority.web2.generation = 2n;
  f.authority.web2.invalidatedAt = 65535n;
  f.state.web2VerifiedAtBlock = false;
  f.authority.hns.acceptedGeneration = 1n;
  f.state.hnsVerifiedAtBlock = true;
  f.state.hnsValidUntil = f.state.now + 20n;
  const result = await readWeb2Community(
    f.client,
    f.profile,
    f.policy,
    f.transport,
  );
  const s = result.verificationSnapshot;
  assert.equal(s.schema, "pirate.directory-verification-snapshot/2");
  assert.equal(s.listingRevision, 1n);
  assert.equal(s.web2.acceptedGeneration, 1n);
  assert.deepEqual(s.web2.authority, {
    verifier: a("8"),
    generation: 2n,
    invalidatedAt: 65535n,
  });
  assert.equal(s.hns.acceptedGeneration, 1n);
  assert.deepEqual(s.hns.authority, {
    verifier: a("9"),
    generation: 1n,
    invalidatedAt: 0n,
  });
  assert.ok(
    Object.isFrozen(s.web2.authority) && Object.isFrozen(s.hns.authority),
  );
  assert.throws(
    () => Object.assign(s.web2.authority, { generation: 1n }),
    TypeError,
  );
  assert.equal(result.eligibility.status, "available");
  if (result.eligibility.status !== "available")
    throw new Error("unexpected unavailable eligibility");
  assert.equal(result.eligibility.web2Verified, false);
  assert.equal(result.eligibility.hnsVerified, true);
  assert.equal(result.eligibility.discoverable, true);
  for (const name of [
    "getWeb2ProofAuthority",
    "getHnsProofAuthority",
    "getWeb2ProofGeneration",
    "getHnsProofGeneration",
  ])
    assert.ok(
      f.state.contractReadBlocks.some(
        ([method, block]) =>
          method === name && block === `0x${s.blockNumber.toString(16)}`,
      ),
    );
  const expired = evaluateWeb2Eligibility(s, f.state.now + 20n, 100n);
  assert.equal(expired.status, "available");
  if (expired.status !== "available")
    throw new Error("unexpected unavailable eligibility");
  assert.equal(expired.web2Verified, false);
  assert.equal(expired.hnsVerified, false);
  assert.equal(expired.discoverable, false);
  f.authority.web2.generation = 3n;
  f.authority.hns.verifier = a("7");
  assert.equal(s.web2.authority.generation, 2n);
  assert.equal(s.hns.authority.verifier, a("9"));
});

test("V3 reader refuses claimed validity from an old generation or an observation at/before invalidation", async () => {
  for (const type of ["web2", "hns"] as const) {
    for (const fault of [
      "generation",
      "before-cutoff",
      "same-block",
    ] as const) {
      const f = await web2DirectoryFixture();
      f.state.hnsVerifiedAtBlock = true;
      f.state.hnsValidUntil = f.state.now + 20n;
      f.authority.hns.acceptedGeneration = 1n;
      const authority = f.authority[type];
      authority.generation = 2n;
      authority.acceptedGeneration = fault === "generation" ? 1n : 2n;
      authority.invalidatedAt = fault === "generation" ? 65535n : 65536n;
      if (fault === "before-cutoff") {
        f.state[`${type}ObservedAt`] = 65535n;
      }
      await assert.rejects(
        readWeb2Community(f.client, f.profile, f.policy, f.transport),
        /directory_verification_snapshot_mismatch/,
      );
    }
  }
});

test("fresh proof in the current generation recovers eligibility without resetting snapshot freshness", async () => {
  for (const type of ["web2", "hns"] as const) {
    const f = await web2DirectoryFixture();
    f.state.web2VerifiedAtBlock = type === "web2";
    f.state.hnsVerifiedAtBlock = type === "hns";
    f.state.hnsValidUntil = f.state.now + 20n;
    f.authority.hns.acceptedGeneration = 1n;
    f.authority[type].generation = 2n;
    f.authority[type].acceptedGeneration = 2n;
    f.authority[type].invalidatedAt = 65535n;
    const result = await readWeb2Community(
      f.client,
      f.profile,
      f.policy,
      f.transport,
    );
    assert.equal(result.eligibility.status, "available");
    if (result.eligibility.status !== "available")
      throw new Error("unexpected unavailable eligibility");
    assert.equal(result.eligibility.web2Verified, type === "web2");
    assert.equal(result.eligibility.hnsVerified, type === "hns");
    assert.equal(result.eligibility.discoverable, true);
    const stale = evaluateWeb2Eligibility(
      result.verificationSnapshot,
      f.state.now + 101n,
      100n,
    );
    assert.equal(stale.status, "unavailable");
    if (stale.status !== "unavailable")
      throw new Error("stale authority accepted");
    assert.equal(stale.reason, "safe_block_stale");
    assert.equal(
      result.verificationSnapshot[type].authority.invalidatedAt,
      65535n,
    );
    f.state.listed = false;
    const delisted = await readWeb2Community(
      f.client,
      f.profile,
      f.policy,
      f.transport,
    );
    assert.equal(delisted.eligibility.status, "available");
    if (delisted.eligibility.status !== "available")
      throw new Error("unexpected unavailable eligibility");
    assert.equal(delisted.eligibility.discoverable, false);
  }
});

test("a community without an HNS proof retains generation zero across HNS emergencies", async () => {
  const f = await web2DirectoryFixture();
  f.authority.hns.generation = 4n;
  f.authority.hns.invalidatedAt = 65536n;
  const result = await readWeb2Community(
    f.client,
    f.profile,
    f.policy,
    f.transport,
  );
  assert.equal(result.verificationSnapshot.hns.revision, 0n);
  assert.equal(result.verificationSnapshot.hns.acceptedGeneration, 0n);
  assert.equal(result.verificationSnapshot.hns.authority.generation, 4n);
  assert.equal(result.eligibility.status, "available");
  if (result.eligibility.status !== "available")
    throw new Error("unexpected unavailable eligibility");
  assert.equal(result.eligibility.web2Verified, true);
  assert.equal(result.eligibility.hnsVerified, false);
  assert.equal(result.eligibility.discoverable, true);
});

test("invalidating HNS preserves an independent newer Web2 generation", async () => {
  const f = await web2DirectoryFixture();
  f.authority.web2.generation = 3n;
  f.authority.web2.acceptedGeneration = 3n;
  f.authority.web2.invalidatedAt = 65534n;
  f.authority.hns.generation = 7n;
  f.authority.hns.acceptedGeneration = 6n;
  f.authority.hns.invalidatedAt = 65535n;
  f.state.hnsValidUntil = f.state.now + 20n;
  const result = await readWeb2Community(
    f.client,
    f.profile,
    f.policy,
    f.transport,
  );
  assert.equal(result.verificationSnapshot.web2.authority.generation, 3n);
  assert.equal(result.verificationSnapshot.hns.authority.generation, 7n);
  assert.equal(result.verificationSnapshot.hns.acceptedGeneration, 6n);
  assert.equal(result.eligibility.status, "available");
  if (result.eligibility.status !== "available")
    throw new Error("unexpected unavailable eligibility");
  assert.equal(result.eligibility.web2Verified, true);
  assert.equal(result.eligibility.hnsVerified, false);
  assert.equal(result.eligibility.discoverable, true);
});

// The normal private runtime must cache genuine URI/receipt provenance. Failure
// cases: returning a prior configuration, substituting a safe-head block for its
// event block, mutable transport objects, and exposing evidence before the
// reader's existing receipt/state/origin/reorg checks complete.
test("Web2 reader returns the exact latest authenticated document and event for persistent configuration consumers", async () => {
  const f = await web2DirectoryFixture(2);
  const result = await readWeb2Community(
    f.client,
    f.profile,
    f.policy,
    f.transport,
  );
  const latest = f.records[1]!;
  assert.deepEqual(result.configurationEvidence, {
    document: canonical(latest.c),
    log: {
      args: {
        communityId: f.profile.communityId,
        revision: 2n,
        controller: latest.c.controller,
        publisher: latest.c.publisher,
        operatorPayments: latest.c.operatorPayments,
        learningRecords: latest.c.learningRecords,
        sha256Digest: latest.pin.sha256,
        uri: latest.pin.uri,
      },
      blockNumber: latest.block,
      blockHash: f.state.hash,
      transactionHash: keccak256(new TextEncoder().encode("v3-config-1")),
      logIndex: 3,
    },
  });
  assert.notEqual(
    result.configurationEvidence.log.blockNumber,
    result.blockNumber,
  );
  assert.ok(Object.isFrozen(result.configurationEvidence));
  assert.ok(Object.isFrozen(result.configurationEvidence.log));
  assert.ok(Object.isFrozen(result.configurationEvidence.log.args));
  assert.throws(
    () =>
      Object.assign(result.configurationEvidence.log.args, {
        uri: "ipfs://changed",
      }),
    TypeError,
  );
});

// Failure cases: a warm read skipping a live chain check, cached bytes that
// fail the digest or root CID being used, and a warm cache masking refused
// chain authority.
test("verified configuration bytes are reused by URI and digest while every chain read stays live", async () => {
  const f = await web2DirectoryFixture(2), cache = memoryIpfsCache({ entries: 8, bytes: 65536 * 4 });
  let fetched = 0;
  const transport = async (request: Request) => { fetched++; return f.transport(request); };
  const cold = await readWeb2Community(f.client, f.profile, f.policy, transport, cache),
    receipts = f.state.queries.length, logs = f.state.logRanges.length, contracts = f.state.contractReadBlocks.length;
  assert.equal(fetched, 2, "one gateway read per history entry when cold");
  const warm = await readWeb2Community(f.client, f.profile, f.policy, transport, cache);
  assert.equal(fetched, 2, "no gateway read when warm");
  assert.deepEqual(warm.config, cold.config);
  assert.deepEqual([f.state.queries.length, f.state.logRanges.length, f.state.contractReadBlocks.length],
    [receipts * 2, logs * 2, contracts * 2], "receipts, logs and contract reads repeat in full");
  const tampered = { read: async () => new TextEncoder().encode("{}") as Uint8Array<ArrayBuffer>, write: async () => {} };
  assert.deepEqual((await readWeb2Community(f.client, f.profile, f.policy, transport, tampered)).config, cold.config);
  assert.equal(fetched, 4, "bytes failing verification are never used");
  f.state.receiptMissing = true;
  await assert.rejects(readWeb2Community(f.client, f.profile, f.policy, transport, cache));
  assert.equal(fetched, 4);
});

test("a new configuration revision is a new URI, read from the gateway once", async () => {
  const f = await web2DirectoryFixture(2), cache = memoryIpfsCache({ entries: 8, bytes: 65536 * 4 }), urls: string[] = [];
  const [older, newer] = f.records;
  await cache.write(older!.pin.uri, older!.pin.sha256, older!.bytes);
  const transport = async (request: Request) => { urls.push(request.url); return f.transport(request); };
  const read = await readWeb2Community(f.client, f.profile, f.policy, transport, cache);
  assert.equal(read.config.configurationRevision, 2);
  assert.equal(urls.length, 1);
  assert.ok(urls[0]!.endsWith(newer!.pin.uri.slice(7)));
});
