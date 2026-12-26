import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { keccak256, zeroHash, type Address, type Hex, type PublicClient } from "viem";
import { hashText } from "../packages/community/common.ts";
import {
  MemoryRecheckStateStore, type HnsParentObservationLike, type HnsProbeContext,
  type HnsVerifierWritePort, type CreateHnsControlObserverOptions,
} from "../packages/community/directory-verification-recheck.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import { directoryInstanceId, sharedNamespaceId } from "../packages/community/shared-identity.ts";
import { directoryV3Build, type Web2DirectoryProfile } from "../packages/community/web2-directory.ts";
import {
  DIRECTORY_RECHECK_CONFIG_SCHEMA, DirectoryVerificationRecheckRunner,
  type DirectoryRecheckConfig, type DirectoryRecheckRunnerOptions,
} from "../services/directory-verification-recheck-runner.ts";

const directory: Address = `0x${"11".repeat(20)}`;
const registry: Address = `0x${"22".repeat(20)}`;
const verifier: Address = `0x${"33".repeat(20)}`;
const controller: Address = `0x${"44".repeat(20)}`;
const block = { number: 87n, hash: hashText("safe"), timestamp: 100_000n };
const auth = {
  active: true, authorizationHash: hashText("authorization"), authorizationRevision: 3n,
  expectedDsKeyTags: [42],
};
const ds = { keyTag: 42, algorithm: 13, digestType: 2, digest: "ab".repeat(32) };
const parent: HnsParentObservationLike = {
  synced: true, rootExists: true, nameState: "CLOSED", chainHeight: 100,
  bestBlockHash: hashText("parent"), dsRecords: [ds],
};

function community(tld: string) {
  const communityKey = hashText(tld);
  const profile: Web2DirectoryProfile = {
    schema: "pirate.web2-directory/3", chainId: 31337, directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash, directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40), deploymentBlock: 1n, communityKey,
    communityId: directoryInstanceId(31337, communityKey), installationId: hashText(tld + "-installation"),
  };
  return { profile, hns: {
    tld, registry, validitySeconds: 86_400n, recheckIntervalSeconds: 3_600n,
    renewBeforeExpirySeconds: 600n, allowAutoRevoke: true,
  } };
}

const first = community("north");
const second = community("south");
type Request = HnsProbeContext & {
  safeBlockHash: Hex; verifier: Address; controller: Address; controllerRevision: bigint;
  challenge: string; issuedAtMs: number; deadlineMs: number;
};
type Reply = { request: Request; observedAtMs: number; parent: HnsParentObservationLike };
function match(request: Request): Reply {
  return { request, observedAtMs: Date.now(), parent };
}

function fixture(options: {
  read?: (request: Request) => Reply | undefined | Promise<Reply>;
  observeParent?: () => Promise<HnsParentObservationLike>;
  observeHns?: DirectoryRecheckRunnerOptions["observeHns"];
  authorization?: CreateHnsControlObserverOptions["readNamespaceAuthorization"];
  both?: boolean; unadmitted?: boolean; moved?: boolean; reorg?: boolean;
  due?: boolean; changedVerifier?: boolean; changedController?: boolean;
} = {}) {
  const communities = options.both ? [first, second] : [first];
  const config: DirectoryRecheckConfig = {
    schema: DIRECTORY_RECHECK_CONFIG_SCHEMA, chainId: 31337, rpcUrl: "https://rpc.invalid",
    pollIntervalSeconds: 60, verifiers: { hnsSignerAddress: verifier }, communities,
  };
  const writes: string[] = [];
  const writer: HnsVerifierWritePort = {
    address: verifier,
    async attachHns() { writes.push("attach"); return { txHash: hashText("attach") }; },
    async revokeHns() { writes.push("revoke"); return { txHash: hashText("revoke") }; },
  };
  const client = {
    getChainId: async () => 31337,
    getBlockNumber: async () => block.number,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) =>
      options.reorg && blockNumber !== undefined ? { ...block, hash: hashText("fork") } : block,
    getCode: async ({ address }: { address: Address }) => address === directory ? directoryV3Runtime : "0x42",
    async readContract(input: { functionName: string; args?: Hex[]; blockNumber: bigint }) {
      assert.equal(input.blockNumber, block.number);
      const { profile, hns } = communities.find(c => c.profile.communityId === input.args?.[0]) ?? first;
      switch (input.functionName) {
        case "namespaceVerifier": return verifier;
        case "registrySource": return { runtimeCodeHash: options.unadmitted ? zeroHash : keccak256("0x42") };
        case "getBinding": return {
          communityKey: profile.communityKey, installationId: options.moved ? hashText("moved") : profile.installationId,
        };
        case "getCommunity": return {
          registry, tldHash: hashText(hns.tld), configurationRevision: 1n, configuration: { controller },
        };
        case "getOrigin": return { controllerRevision: options.changedController ? 5n : 4n };
        case "getWeb2Verification": return [0n, {}];
        case "getWeb2ProofAuthority": return [controller, 1n, 0n];
        case "getWeb2ProofGeneration": return 0n;
        case "isWeb2Verified": return false;
        case "getHnsAttachment": return [2n, {
          registry, namespaceId: sharedNamespaceId(hns.tld), controllerRevision: 4n,
          namespaceAuthorizationHash: auth.authorizationHash, namespaceAuthorizationRevision: 3n,
          observedAt: block.timestamp - 100n, validUntil: block.timestamp + (options.due ? 30n : 7_200n),
          hnsHeight: 99n, hnsBlockHash: hashText("prior"), evidenceSha256: hashText("evidence"),
        }];
        case "getHnsProofAuthority": return [options.changedVerifier ? controller : verifier, 1n, 0n];
        case "getHnsProofGeneration": return 1n;
        case "isHnsVerified": return true;
        default: throw new Error(input.functionName);
      }
    },
  } as unknown as PublicClient;
  const requests: Request[] = [];
  const authorizations: { registry: Address; namespaceId: Hex; safeBlockNumber: bigint }[] = [];
  const parents: string[] = [];
  const source = {
    async readIndependent(request: Request) { requests.push(request); return options.read?.(request); },
    async observeParent(tld: string) { parents.push(tld); return options.observeParent?.() ?? parent; },
    async readNamespaceAuthorization(input: typeof authorizations[number]) {
      authorizations.push(input);
      return options.authorization ? options.authorization(input) : auth;
    },
  };
  const stateStore = new MemoryRecheckStateStore();
  const runner = new DirectoryVerificationRecheckRunner({
    config, client, writers: { hns: writer }, stateStore, observeHns: options.observeHns,
    ...(options.read ? { hnsObservationSource: source } : {}),
  });
  return { runner, requests, parents, authorizations, stateStore, writes };
}

test("runner preserves unconfigured and explicit HNS observers", async () => {
  const empty = fixture();
  const result = (await empty.runner.runOnce()).results[0]!.hns;
  assert.equal(result.action, "deferred_unavailable");
  assert.equal(result.reason, "hns_observer_unconfigured");
  const custom = fixture({ observeHns: async () => ({ kind: "unavailable", reason: "custom" }) });
  assert.equal((await custom.runner.runOnce()).results[0]!.hns.reason, "custom");
  assert.deepEqual([...empty.writes, ...custom.writes], []);
});

test("runner rechecks two bound attachments once, skips the next tick and rejects replay", async () => {
  let saved: Reply | undefined;
  const fx = fixture({ both: true, read: request => {
    if (request.tld === "north") return saved ??= match(request);
    return match(request);
  } });
  const tick = await fx.runner.runOnce();
  assert.deepEqual(tick.results.map(r => r.hns.action), ["rechecked_ok", "rechecked_ok"]);
  assert.deepEqual(fx.parents, ["north", "south"]);
  assert.deepEqual(fx.authorizations, [first, second].map(c => ({
    registry, namespaceId: sharedNamespaceId(c.hns.tld), safeBlockNumber: block.number,
  })));
  for (const [i, item] of [first, second].entries()) {
    const request = fx.requests[i]!;
    assert.deepEqual(request.profile, item.profile);
    assert.equal(request.verifier, verifier);
    assert.equal(request.controller, controller);
    assert.equal(request.controllerRevision, 4n);
    assert.equal(request.safeBlockHash, block.hash);
    assert.equal(request.safeBlockTimestamp, block.timestamp);
    assert.ok(request.deadlineMs > request.issuedAtMs);
    assert.equal(tick.results[i]!.hns.observedAt, block.timestamp);
    assert.equal(tick.results[i]!.web2.action, "skipped_unconfigured");
  }
  const before = fx.stateStore.entries();
  assert.equal(before.length, 2);
  const skipped = await fx.runner.runOnce();
  assert.deepEqual(skipped.results.map(r => r.hns.action), ["skipped_not_due", "skipped_not_due"]);
  assert.deepEqual(fx.stateStore.entries(), before);
  assert.equal(fx.requests.length, 2);
  const replay = await fx.runner.runOnce({ force: true });
  assert.deepEqual(replay.results.map(r => r.hns.action), ["deferred_unavailable", "rechecked_ok"]);
  assert.equal(new Set(fx.requests.map(r => r.challenge)).size, 4);
  assert.deepEqual(fx.stateStore.entries().map(s => s.consecutiveUnavailable), [1, 0]);
  assert.deepEqual(fx.writes, []);
});

for (const [parentMs, receiptMs, observedMs, expected] of [
  [3000, 100, 2000, "deferred_unavailable"],
  [100, 3000, 2000, "rechecked_ok"],
  [100, 3000, 3001, "deferred_unavailable"],
  [3000, 100, 100, "rechecked_ok"],
  [10_000, 100, 100, "deferred_unavailable"],
] as const) {
  test(`runner checks reply time at receipt (parent +${parentMs}, reply +${receiptMs}, observed +${observedMs})`, async t => {
    const start = Date.now();
    let now = start;
    t.mock.method(Date, "now", () => now);
    async function finishAt(ms: number) {
      // Let the first read and its promise handlers finish before advancing the clock.
      if (ms > Math.min(parentMs, receiptMs)) await setImmediate();
      now = start + ms;
    }
    const fx = fixture({
      async observeParent() { await finishAt(parentMs); return parent; },
      async read(request) {
        await finishAt(receiptMs);
        return { request, observedAtMs: start + observedMs, parent };
      },
    });
    const track = (await fx.runner.runOnce()).results[0]!.hns;
    assert.equal(track.action, expected);
    assert.deepEqual(fx.writes, []);
  });
}

test("runner defers missing, stale, mismatched or disputed evidence even with auto-revoke", async () => {
  const failures: Record<string, (request: Request) => Reply | undefined> = {
    missing: () => undefined,
    offline: () => { throw new Error("private reader detail"); },
    old: r => ({ ...match(r), observedAtMs: r.issuedAtMs - 1 }),
    late: r => ({ ...match(r), observedAtMs: r.deadlineMs + 1 }),
    community: r => match({ ...r, profile: second.profile }),
    name: r => match({ ...r, tld: second.hns.tld }),
    installation: r => match({ ...r, profile: { ...r.profile, installationId: second.profile.installationId } }),
    snapshot: r => match({ ...r, safeBlockHash: hashText("other") }),
    loss: r => ({ ...match(r), parent: { ...parent, rootExists: false } }),
    digest: r => ({ ...match(r), parent: { ...parent, dsRecords: [{ ...ds, digest: "cd".repeat(32) }] } }),
    tip: r => ({ ...match(r), parent: { ...parent, bestBlockHash: hashText("other") } }),
    unsynced: r => ({ ...match(r), parent: { ...parent, synced: false } }),
  };
  for (const [label, read] of Object.entries(failures)) {
    const fx = fixture({ read });
    for (const count of [1, 2]) {
      const track = (await fx.runner.runOnce({ force: true })).results[0]!.hns;
      assert.equal(track.action, "deferred_unavailable", label);
      assert.match(track.reason!, /^hsd_observe_error:hns_independent_/, label);
      assert.equal(fx.requests.length, count);
      assert.equal(fx.stateStore.entries()[0]?.consecutiveUnavailable, count);
      assert.deepEqual(fx.writes, []);
    }
  }
});

test("a matched parent cannot replace directory admission, delegation or renewal authority", async () => {
  const denied = fixture({ read: match, unadmitted: true });
  assert.equal((await denied.runner.runOnce()).results[0]!.hns.reason, "hns_registry_not_admitted");
  assert.equal(denied.requests.length, 0);
  for (const options of [
    { moved: true }, { reorg: true }, { changedVerifier: true }, { changedController: true }, { due: true },
    { authorization: async () => undefined },
    { authorization: async () => ({ ...auth, authorizationRevision: 4n }) },
    { authorization: async () => ({ ...auth, expectedDsKeyTags: [43] }) },
    { authorization: async () => ({ ...auth, active: false }) },
  ]) {
    const fx = fixture({ read: match, ...options });
    const result = (await fx.runner.runOnce()).results[0]!.hns;
    assert.equal(result.action, "deferred_unavailable");
    assert.notEqual(result.reason, "hns_observer_unconfigured");
    assert.deepEqual(fx.writes, []);
  }
});
