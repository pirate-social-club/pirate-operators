import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeAbiParameters, encodeFunctionResult, parseAbi, type Hex } from "viem";
import { CommunityError } from "../../../packages/community/common.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import { directoryV3Build } from "../../../packages/community/web2-directory.ts";
import {
  signRecord,
  type TrustAnchor,
} from "../../../deploy/linux/installed-records.ts";
import {
  deriveWeb2EnsMirrorSuccessorInputs,
  openInstalledCommunityEnsMirror,
  openProductionWeb2EnsMirror,
  readSignedWeb2EnsMirrorAdmission,
  type Web2EnsMirrorAdmission,
} from "../../../deploy/linux/web2-ens-mirror.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../../../deploy/linux/web2-production-bootstrap.ts";
import type { Web2InstallPlan } from "../../../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../../../deploy/linux/web2-runtime-binding.ts";
import { encodeIpnsContenthash } from "../server/ens-contenthash.ts";
import { parseRenewalState } from "../server/web2-ens-mirror-renewal.ts";
import {
  canonicalBareIpnsKey,
  classifyEnsPublishOutage,
  createOriginMirrorAdmissionVerifier,
  createWeb2EnsMirrorSetup,
  IPNS_PUBLISH_TTL_SECONDS,
  IPNS_REFRESH_INTERVAL_SECONDS,
  mirrorsForNewPage,
  validateEnsMirrorConfig,
  type CheckedListenerReceipt,
  type EnsListenerProvider,
  type Web2EnsMirrorSelection,
} from "../server/web2-ens-mirror.ts";
import {
  ENS_FAILED,
  ensContentValue,
  ensMirrorIsConnected,
  ensPageState,
  ensRefusal,
  ensRenewalAlert,
} from "../src/setup/ens-mirror-model.ts";

// Failure modes this offline integration suite protects against:
// 1. Accepting an unverified, malformed, or mismatched listener receipt or CAR
//    whose communityId, canonicalOrigin, or CAR SHA-256 does not match the
//    verified ordinary Web2 selection.
// 2. Allowing browser requests to supply filesystem paths, RPC URLs, key labels,
//    IPNS creation flags, or raw storage tokens.
// 3. Leaking the IPNS token into disk state, views, outcomes, or
//    sanitized outage errors, or reading the token outside ens-publish.
// 4. Publishing without explicit operator confirmation bound to the reviewed
//    rootCid, carSha256, and saved ENS name, or silently creating a second IPNS
//    key after one was already persisted.
// 5. Collapsing ENS RPC/provider outages into "missing" ("Not found yet"),
//    swallowing malformed 502 provider responses as "unavailable", or letting
//    read-only Check again mutate IPNS or touch the storage token.
// 6. Carrying a stale "Found" check observation across an ENS name change, or
//    showing green Connected before check=found, publishedCid=checkedCid, and
//    mirrorAdmission=admitted all hold.
// 7. Accepting fixture:true on client bootstrap readback, silently dropping
//    configured mirrors on read errors, or modifying signed releases instead of
//    deriving successor inputs with installationId/origin/communityId checks.
// 8. Allowing concurrent ens-mirror actions to race, suggesting replacement key
//    creation on custody conflict, or enabling explicit ENS mirror admission in
//    exclusive hosted-origin named mode.

const COMMUNITY_KEY: Hex = `0x${"ab".repeat(32)}`;
const COMMUNITY_ID: Hex = directoryInstanceId(6343, COMMUNITY_KEY);
const OTHER_COMMUNITY_ID: Hex = directoryInstanceId(6343, `0x${"cd".repeat(32)}`);
const CANONICAL_ORIGIN = "https://songs.example.com";
const SOURCE_COMMIT = "1234567890abcdef1234567890abcdef12345678";
const RELEASE_MANIFEST_SHA256 = "f".repeat(64);
const RPC_URL = "https://rpc.example.invalid";
const SECRET_TOKEN = "filebase-secret-token-never-leak-9f8e7d6c";
const INSTALLATION_ID: Hex = `0x${"ef".repeat(32)}`;
const RESOLVER_ADDRESS = "0x4976fb03C32e5B8cfe2b6cCB31c09Ba78EBaBa41";
const SAFE_BLOCK_HASH: Hex = `0x${"11".repeat(32)}`;

const REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
]);
const RESOLVER_ABI = parseAbi([
  "function contenthash(bytes32 node) view returns (bytes)",
]);

function makeEd25519IpnsKey(fillByte: number): string {
  const pub = new Uint8Array(36);
  pub.set([0x08, 0x01, 0x12, 0x20], 0);
  pub.fill(fillByte, 4);
  return CID.createV1(0x72, identity.digest(pub)).toString(base36);
}

async function makeRsaIpnsKey(seed: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(seed));
  return CID.createV1(0x72, digest).toString(base36);
}

async function makeFixtureArtifacts() {
  const car = new TextEncoder().encode("fixture-checked-listener-car-bytes-v1");
  const carSha256 = createHash("sha256").update(car).digest("hex");
  const rootDigest = await sha256.digest(car);
  const rootCid = CID.createV1(0x70, rootDigest).toString();
  const prevMirrorDigest = await sha256.digest(new TextEncoder().encode("prior-mirror-v0"));
  const priorMirrorCid = CID.createV1(0x70, prevMirrorDigest).toString();
  const activeMirrorDigest = await sha256.digest(new TextEncoder().encode("active-mirror-v0"));
  const activeMirrorCid = CID.createV1(0x70, activeMirrorDigest).toString();
  const ipnsKey = makeEd25519IpnsKey(7);
  const otherIpnsKey = makeEd25519IpnsKey(9);
  const rsaIpnsKey = await makeRsaIpnsKey("rsa-ipns-key-fixture");
  const receipt: CheckedListenerReceipt = {
    schema: "pirate.listener-offline-check/1",
    canonicalOrigin: CANONICAL_ORIGIN,
    expectedCommunityId: COMMUNITY_ID,
    sourceCommit: SOURCE_COMMIT,
    rootCid,
    carSha256,
    releaseManifestSha256: RELEASE_MANIFEST_SHA256,
  };
  const selection: Web2EnsMirrorSelection = {
    communityId: COMMUNITY_ID,
    origin: CANONICAL_ORIGIN,
  };
  return {
    car,
    carSha256,
    rootCid,
    priorMirrorCid,
    activeMirrorCid,
    ipnsKey,
    otherIpnsKey,
    rsaIpnsKey,
    receipt,
    selection,
  };
}

function makeIpnsCredential(token: string | null) {
  let useCount = 0;
  return {
    get useCount() {
      return useCount;
    },
    async isConfigured() {
      return token !== null;
    },
    async useIpnsToken<T>(action: (value: string) => Promise<T>): Promise<T> {
      useCount++;
      if (token === null) {
        throw new CommunityError("media_storage_credential_missing", 409);
      }
      return action(token);
    },
  };
}

function makeTrustKeypair(keyId = "host-issuer-test-1"): {
  trust: TrustAnchor;
  privateKey: Uint8Array;
} {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" });
  return {
    trust: { keyId, spki: Buffer.from(spki).toString("base64") },
    privateKey: new Uint8Array(pkcs8),
  };
}

test("publishes via real Filebase/ENS providers, checks read-only, verifies admission, and recovers across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-mirror-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  assert.ok(fx.ipnsKey.startsWith("k51"));
  assert.ok(fx.rsaIpnsKey.startsWith("k2k4"));
  assert.equal(canonicalBareIpnsKey(fx.rsaIpnsKey), fx.rsaIpnsKey);

  const storage = makeIpnsCredential(SECRET_TOKEN);
  let activeMirrors: string[] = [fx.activeMirrorCid];
  let createdKey = false;
  let pinnedRoot = false;
  let publishedPath = "";
  let ensContenthash: Hex = "0x";
  let failEnsRpc = false;
  let nowSec = 1_765_000_000;

  const expectedContenthash = encodeIpnsContenthash(fx.ipnsKey);
  const elsewhereContenthash = encodeIpnsContenthash(fx.otherIpnsKey);

  const fakeFetcher: typeof fetch = async (input) => {
    const req = input instanceof Request ? input : new Request(input);
    const url = new URL(req.url);

    if (url.origin === "https://rpc.filebase.io") {
      assert.equal(req.headers.get("authorization"), `Bearer ${SECRET_TOKEN}`);
      if (url.pathname === "/api/v0/key/list") {
        return Response.json({
          Keys: createdKey ? [{ Name: "community-listener", Id: fx.ipnsKey }] : [],
        });
      }
      if (url.pathname === "/api/v0/key/gen") {
        assert.equal(url.searchParams.get("arg"), "community-listener");
        createdKey = true;
        return Response.json({ Name: "community-listener", Id: fx.ipnsKey });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        if (!pinnedRoot) {
          return Response.json({ Message: "path is not pinned" }, { status: 500 });
        }
        return Response.json({
          Keys: { [fx.rootCid]: { Type: "recursive" } },
        });
      }
      if (url.pathname === "/api/v0/dag/import") {
        pinnedRoot = true;
        return new Response(
          JSON.stringify({ Root: { Cid: { "/": fx.rootCid }, PinErrorMsg: "" } }) + "\n",
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v0/name/publish") {
        assert.equal(url.searchParams.get("key"), "community-listener");
        publishedPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: fx.ipnsKey, Value: publishedPath });
      }
      if (url.pathname === "/api/v0/name/resolve") {
        return Response.json({ Path: publishedPath });
      }
      throw new Error(`unexpected filebase path: ${url.pathname}`);
    }

    if (url.origin === RPC_URL) {
      if (failEnsRpc) {
        throw new Error(`RPC timeout reaching ${RPC_URL} with ${SECRET_TOKEN}`);
      }
      const payload = (await req.json()) as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (payload.method === "eth_chainId") {
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: "0x1" });
      }
      if (payload.method === "eth_getBlockByNumber") {
        return Response.json({
          jsonrpc: "2.0",
          id: payload.id,
          result: { number: "0x1400000", hash: SAFE_BLOCK_HASH },
        });
      }
      if (payload.method === "eth_call") {
        const call = payload.params[0] as { to: string };
        if (call.to.toLowerCase() === "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e") {
          const encoded = encodeFunctionResult({
            abi: REGISTRY_ABI,
            functionName: "resolver",
            result: RESOLVER_ADDRESS,
          });
          return Response.json({ jsonrpc: "2.0", id: payload.id, result: encoded });
        }
        const encoded = encodeFunctionResult({
          abi: RESOLVER_ABI,
          functionName: "contenthash",
          result: ensContenthash,
        });
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: encoded });
      }
    }

    throw new Error(`unexpected fetch url: ${url.toString()}`);
  };

  const mirrorAdmission = createOriginMirrorAdmissionVerifier({
    transport: async (req) => {
      assert.equal(new URL(req.url).pathname, "/.well-known/pirate-client.json");
      return Response.json({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: CANONICAL_ORIGIN,
        communityId: COMMUNITY_ID,
        mirrors: activeMirrors,
      });
    },
    readConfiguredMirrors: async () => [fx.priorMirrorCid],
  });

  const makeSetup = () =>
    createWeb2EnsMirrorSetup({
      directory: dir,
      ipnsCredential: storage,
      checkedListener: {
        receipt: fx.receipt,
        loadCar: async () => fx.car,
      },
      ensConfig: {
        rpcUrl: RPC_URL,
        keyLabel: "community-listener",
        allowCreate: true,
      },
      mirrorAdmission,
      fetcher: fakeFetcher,
      clock: () => nowSec,
    });

  const setup = await makeSetup();

  const initial = await setup.read(fx.selection);
  assert.equal(initial.state, "idle");
  assert.equal(initial.ens, null);
  assert.equal(initial.ipns, null);
  assert.equal(initial.canonicalOrigin, CANONICAL_ORIGIN);
  assert.equal(initial.checkedListener?.rootCid, fx.rootCid);
  assert.equal(initial.mirrorAdmission, "pending");
  assert.deepEqual(initial.nextMirrors, [
    fx.priorMirrorCid,
    fx.activeMirrorCid,
    fx.rootCid,
  ]);
  assert.equal(storage.useCount, 0);

  const selected = await setup.act("ens-select", { ens: "Harbor.ETH" }, fx.selection);
  assert.equal(selected.action, "ens-select");
  assert.equal(selected.ens, "harbor.eth");
  assert.equal(storage.useCount, 0);

  await assert.rejects(
    () => setup.act("ens-check", {}, fx.selection),
    (err: unknown) => err instanceof CommunityError && err.code === "ens_mirror_not_published",
  );

  // Explicit publish confirmation bound to saved ENS name + checked CAR hashes.
  const published = await setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  assert.equal(published.action, "ens-publish");
  assert.equal(published.state, "published");
  assert.equal(published.ens, "harbor.eth");
  assert.equal(published.ipns, fx.ipnsKey);
  assert.equal(published.rootCid, fx.rootCid);
  assert.equal(published.mirrorAdmission, "pending");
  assert.equal(storage.useCount, 1);

  const journalPath = join(dir, "web2-ens-mirror-original.json");
  const journalStat = await stat(journalPath);
  assert.equal(journalStat.mode & 0o077, 0);
  const rawJournal = await readFile(journalPath, "utf8");
  assert.equal(rawJournal.includes(SECRET_TOKEN), false);

  // Read-only Check again: missing -> elsewhere -> outage -> found.
  nowSec += 10;
  const checkMissing = await setup.act("ens-check", {}, fx.selection);
  assert.equal(checkMissing.action, "ens-check");
  assert.equal(checkMissing.outcome, "missing");
  assert.equal(checkMissing.mirrorAdmission, "pending");
  assert.equal(storage.useCount, 1);

  nowSec += 10;
  ensContenthash = elsewhereContenthash;
  const checkElsewhere = await setup.act("ens-check", {}, fx.selection);
  assert.equal(checkElsewhere.action, "ens-check");
  assert.equal(checkElsewhere.outcome, "elsewhere");

  nowSec += 10;
  failEnsRpc = true;
  const checkOutage = await setup.act("ens-check", {}, fx.selection);
  assert.equal(checkOutage.action, "ens-check");
  assert.equal(checkOutage.outcome, "unavailable");
  assert.equal(JSON.stringify(checkOutage).includes(SECRET_TOKEN), false);
  assert.equal(JSON.stringify(checkOutage).includes(RPC_URL), false);

  nowSec += 10;
  failEnsRpc = false;
  ensContenthash = expectedContenthash;
  activeMirrors = [fx.priorMirrorCid, fx.activeMirrorCid, fx.rootCid];
  const checkFound = await setup.act("ens-check", {}, fx.selection);
  assert.equal(checkFound.action, "ens-check");
  assert.equal(checkFound.outcome, "found");
  assert.equal(checkFound.mirrorAdmission, "admitted");
  assert.equal(storage.useCount, 1);

  // Restart recovery preserves full state.
  const restarted = await makeSetup();
  const recovered = await restarted.read(fx.selection);
  assert.equal(recovered.state, "published");
  assert.equal(recovered.ens, "harbor.eth");
  assert.equal(recovered.ipns, fx.ipnsKey);
  assert.equal(recovered.published?.rootCid, fx.rootCid);
  assert.equal(recovered.mirrorAdmission, "admitted");
  assert.equal(recovered.check?.outcome, "found");
  assert.equal(recovered.check?.checkedAt, nowSec);

  // Changing ENS name clears stale "found" observation while keeping published IPNS.
  await restarted.act("ens-select", { ens: "anchor.eth" }, fx.selection);
  const afterRename = await restarted.read(fx.selection);
  assert.equal(afterRename.ens, "anchor.eth");
  assert.equal(afterRename.ipns, fx.ipnsKey);
  assert.equal(afterRename.check, null);

  // If a later signed ensConfig.expectedIpns conflicts with persisted state.published.ipns,
  // refuse publish with custody conflict before touching storage token or provider.
  let conflictProviderCalled = false;
  const conflictStorage = makeIpnsCredential(SECRET_TOKEN);
  const conflicted = await createWeb2EnsMirrorSetup({
    directory: dir,
    ipnsCredential: conflictStorage,
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: {
      rpcUrl: RPC_URL,
      keyLabel: "community-listener",
      expectedIpns: fx.otherIpnsKey,
      allowCreate: false,
    },
    provider: {
      async publishEnsListener() {
        conflictProviderCalled = true;
        return { ipns: fx.otherIpnsKey, rootCid: fx.rootCid };
      },
      async checkEnsContent() {
        return "missing";
      },
    },
  });
  const conflictOutcome = await conflicted.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "anchor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  assert.deepEqual(conflictOutcome, {
    action: "ens-publish",
    state: "unavailable",
    errorCode: "ens_mirror_ipns_key_custody_conflict",
  });
  assert.equal(conflictStorage.useCount, 0);
  assert.equal(conflictProviderCalled, false);
});

test("enforces provider validators, busy serialization, 502 malformed provider responses, and custody conflict alerts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-refusals-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  const storage = makeIpnsCredential(SECRET_TOKEN);

  // Provider validateRpcUrl rejects http:// and validateKeyLabel rejects "self".
  assert.throws(
    () =>
      validateEnsMirrorConfig({
        rpcUrl: "http://rpc.example.invalid",
        keyLabel: "listener",
        allowCreate: true,
      }),
    (err: unknown) => err instanceof CommunityError && err.code === "ens_mirror_config_invalid",
  );
  assert.throws(
    () =>
      validateEnsMirrorConfig({
        rpcUrl: RPC_URL,
        keyLabel: "self",
        allowCreate: true,
      }),
    (err: unknown) => err instanceof CommunityError && err.code === "ens_mirror_config_invalid",
  );
  assert.throws(
    () =>
      validateEnsMirrorConfig({
        rpcUrl: RPC_URL,
        keyLabel: "listener",
        expectedIpns: `ipns://${fx.ipnsKey}`,
        allowCreate: false,
      }),
    (err: unknown) => err instanceof CommunityError && err.code === "ens_mirror_config_invalid",
  );

  // Custody conflicts classify separately and never suggest creating a replacement.
  for (const code of [
    "ens_key_mismatch",
    "ens_key_ambiguous",
    "ens_key_label_occupied",
  ]) {
    const classified = classifyEnsPublishOutage(new Error(code));
    assert.equal(classified, "ens_mirror_ipns_key_custody_conflict");
    assert.match(ENS_FAILED[classified], /Don’t create a new one/);
  }
  assert.equal(
    classifyEnsPublishOutage(new Error("ens_key_missing")),
    "ens_mirror_ipns_key_missing",
  );
  assert.equal(
    classifyEnsPublishOutage(new Error("ens_filebase_auth_failed")),
    "ens_mirror_storage_auth_failed",
  );

  let releasePublish: (() => void) | undefined;
  let publishReturn: unknown = { ipns: fx.ipnsKey, rootCid: fx.rootCid };
  let checkReturn: unknown = "missing";
  let blockPublish = false;

  const provider: EnsListenerProvider = {
    async publishEnsListener() {
      if (blockPublish) {
        await new Promise<void>((resolve) => {
          releasePublish = resolve;
        });
      }
      return publishReturn as { ipns: string; rootCid: string };
    },
    async checkEnsContent() {
      return checkReturn as "found" | "missing" | "elsewhere";
    },
  };

  const setup = await createWeb2EnsMirrorSetup({
    directory: dir,
    ipnsCredential: storage,
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "listener", allowCreate: true },
    provider,
  });

  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);

  // Wrong expectedEns is refused.
  await assert.rejects(
    () =>
      setup.act(
        "ens-publish",
        {
          confirmPublish: true,
          expectedEns: "other.eth",
          expectedRootCid: fx.rootCid,
          expectedCarSha256: fx.carSha256,
        },
        fx.selection,
      ),
    (err: unknown) => err instanceof CommunityError && err.code === "ens_mirror_name_changed",
  );

  // Malformed publish provider response throws 502.
  publishReturn = { ipns: "not-a-valid-ipns", rootCid: fx.rootCid };
  await assert.rejects(
    () =>
      setup.act(
        "ens-publish",
        {
          confirmPublish: true,
          expectedEns: "harbor.eth",
          expectedRootCid: fx.rootCid,
          expectedCarSha256: fx.carSha256,
        },
        fx.selection,
      ),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "ens_mirror_provider_response_invalid" &&
      err.status === 502,
  );

  // Busy fence serializes concurrent actions.
  publishReturn = { ipns: fx.ipnsKey, rootCid: fx.rootCid };
  blockPublish = true;
  const firstPublish = setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(
    () => setup.act("ens-select", { ens: "anchor.eth" }, fx.selection),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_ens_mirror_busy" &&
      err.status === 409,
  );
  releasePublish?.();
  await firstPublish;

  // Malformed check provider response throws 502 (never swallowed as "unavailable").
  checkReturn = "not-a-valid-status";
  await assert.rejects(
    () => setup.act("ens-check", {}, fx.selection),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "ens_mirror_provider_response_invalid" &&
      err.status === 502,
  );

  // Mismatched selection is refused.
  await assert.rejects(
    () =>
      setup.act(
        "ens-select",
        { ens: "harbor.eth" },
        { communityId: OTHER_COMMUNITY_ID, origin: CANONICAL_ORIGIN },
      ),
    (err: unknown) =>
      err instanceof CommunityError && err.code === "ens_mirror_receipt_selection_mismatch",
  );
});

test("rejects fixture:true readback and readConfiguredMirrors failures without dropping mirrors", async () => {
  const fx = await makeFixtureArtifacts();

  const fixtureVerifier = createOriginMirrorAdmissionVerifier({
    transport: async () =>
      Response.json({
        schema: "pirate.community-client-config/1",
        fixture: true,
        canonicalOrigin: CANONICAL_ORIGIN,
        communityId: COMMUNITY_ID,
        mirrors: [fx.rootCid],
      }),
  });
  const fixtureResult = await fixtureVerifier.checkAdmission({
    origin: CANONICAL_ORIGIN,
    communityId: COMMUNITY_ID,
    rootCid: fx.rootCid,
  });
  assert.equal(fixtureResult.state, "unavailable");

  const brokenConfiguredVerifier = createOriginMirrorAdmissionVerifier({
    transport: async () =>
      Response.json({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: CANONICAL_ORIGIN,
        communityId: COMMUNITY_ID,
        mirrors: [],
      }),
    readConfiguredMirrors: async () => {
      throw new Error("corrupt graph binding");
    },
  });
  const brokenResult = await brokenConfiguredVerifier.checkAdmission({
    origin: CANONICAL_ORIGIN,
    communityId: COMMUNITY_ID,
    rootCid: fx.rootCid,
  });
  assert.equal(brokenResult.state, "unavailable");
});

test("verifies signed admission, opens production mirror, derives successor mirrors, and refuses named mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-signed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);

  const fx = await makeFixtureArtifacts();
  const { trust, privateKey } = makeTrustKeypair();
  const otherKeypair = makeTrustKeypair("wrong-issuer");

  const carFile = join(dir, "site.car");
  await writeFile(carFile, fx.car, { mode: 0o600 });

  const admissionBody: Web2EnsMirrorAdmission = {
    schema: "pirate.web2-ens-mirror-admission/1",
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
    receipt: fx.receipt,
    carFile,
    ensConfig: {
      rpcUrl: RPC_URL,
      keyLabel: "community-listener",
      expectedIpns: fx.ipnsKey,
      allowCreate: false,
    },
  };
  const signedAdmission = signRecord(admissionBody, trust, privateKey);
  const admissionFile = join(dir, "web2-ens-mirror-admission.json");
  await writeFile(admissionFile, JSON.stringify(signedAdmission), { mode: 0o600 });

  // Valid signed admission passes.
  const verified = await readSignedWeb2EnsMirrorAdmission({
    admissionFile,
    optional: false,
    trust,
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
  });
  assert.deepEqual(verified, admissionBody);

  // Wrong trust anchor is refused.
  await assert.rejects(() =>
    readSignedWeb2EnsMirrorAdmission({
      admissionFile,
      optional: false,
      trust: otherKeypair.trust,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
    }),
  );

  // Optional missing file returns null.
  const absent = await readSignedWeb2EnsMirrorAdmission({
    admissionFile: join(dir, "missing.json"),
    optional: true,
    trust,
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
  });
  assert.equal(absent, null);

  // openProductionWeb2EnsMirror opens using signed admission and verifies CAR digest.
  const fakePolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId: INSTALLATION_ID,
    origin: CANONICAL_ORIGIN,
    generation: 1,
    durableScope: "66".repeat(32),
    hostFingerprint: `0x${"55".repeat(32)}`,
    nativeRuntimeDirectory: "/var/lib/pirate",
    currentAdmissionFile: join(dir, "admission.json"),
    bindingDirectory: dir,
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin: CANONICAL_ORIGIN,
      upstream: "https://127.0.0.1:8787",
      upstreamServerName: "songs.example.com",
      upstreamCaFile: join(dir, "ca.pem"),
      upstreamCaSha256: "a".repeat(64),
      executable: "/usr/bin/caddy",
      executableSha256: "b".repeat(64),
      configurationFile: join(dir, "Caddyfile"),
      dataDirectory: join(dir, "caddy-data"),
      httpPort: 80,
      httpsPort: 443,
      tls: {
        kind: "public-acme",
        directory: "https://acme.example.invalid/directory",
      },
    },
    target: {
      kind: "docker",
      containers: [
        {
          key: "app",
          name: "pirate-app",
          roles: ["application"],
          argv: ["/usr/bin/node", "/opt/pirate/release-1/app.js"],
          mounts: [],
          configurationDigest: "a".repeat(64),
        },
      ],
    },
    graph: {
      installationId: INSTALLATION_ID,
      durableScope: "66".repeat(32),
      releaseRoot: "/opt/pirate/release-1",
      secretBindings: [],
      actors: [],
      maintenanceConfiguration: {
        version: 1, scope: "66".repeat(32), name: "maintenance",
        intervalSeconds: 300, retryDelaySeconds: 30, leaseMs: 120_000,
      },
      allowedOrigins: [CANONICAL_ORIGIN],
      applicationBindings: [
        { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([fx.priorMirrorCid]) },
      ],
    },
  } as unknown as Web2RuntimeBindingPolicy;

  const prodMirror = await openProductionWeb2EnsMirror({
    wizardDirectory: dir,
    admissionFile,
    trust,
    installationId: INSTALLATION_ID,
    bindingPolicy: fakePolicy,
    canonicalIngress: { port: 8443, caFile: join(dir, "ca.pem") },
    lease: { assertHeld: async () => {} } as never,
    clientBootstrapTransport: async () =>
      Response.json({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: CANONICAL_ORIGIN,
        communityId: COMMUNITY_ID,
        mirrors: [fx.priorMirrorCid],
      }),
    provider: {
      async publishEnsListener(input) {
        return { ipns: fx.ipnsKey, rootCid: input.rootCid };
      },
      async checkEnsContent() {
        return "found";
      },
    },
  });
  assert.ok(prodMirror);
  const prodView = await prodMirror.read(fx.selection);
  assert.equal(prodView.mirrorAdmission, "pending");
  assert.deepEqual(prodView.nextMirrors, [fx.priorMirrorCid, fx.rootCid]);

  // deriveWeb2EnsMirrorSuccessorInputs preserves prior + active mirrors and checks pins.
  const originalPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "web2-" + "22".repeat(32),
    installationId: INSTALLATION_ID,
    generation: 1,
    draft: {
      origin: CANONICAL_ORIGIN,
      enrollment: {
        enrollmentId: `0x${"22".repeat(32)}` as Hex,
        communityId: COMMUNITY_ID,
        installationId: INSTALLATION_ID,
        profile: {
          schema: "pirate.web2-directory/3",
          chainId: 6343,
          directory: "0x3333333333333333333333333333333333333333",
          directoryCodeHash: directoryV3Build.runtimeCodeHash,
          directoryAbiSha256: directoryV3Build.abiSha256,
          sourceCommit: SOURCE_COMMIT,
          deploymentBlock: "100",
          communityId: COMMUNITY_ID,
          communityKey: COMMUNITY_KEY,
          installationId: INSTALLATION_ID,
        },
      },
    },
  } as unknown as Web2InstallPlan;

  const derived = deriveWeb2EnsMirrorSuccessorInputs(
    {
      sourceHead: "1".repeat(40),
      sourceTree: "2".repeat(40),
      installedReleaseRoot: "/opt/pirate/release-2",
      imageId: `sha256:${"3".repeat(64)}`,
      builtArtifacts: {
        files: { "app.js": "a".repeat(64) },
        sourceHashes: { "src.ts": "b".repeat(64) },
        execution: {
          serviceEntry: "deploy/linux/web2-service.ts",
          nodeBinary: "/usr/bin/node",
        } as never,
      },
      priorPolicy: fakePolicy,
      originalPlan,
      successorContainers: [
        { key: "app", name: "pirate-app-2", configurationDigest: "c".repeat(64) },
      ],
      issuedAt: 1_765_000_000,
      expiresAt: 1_765_003_600,
    },
    admissionBody,
    [fx.activeMirrorCid],
  );
  assert.deepEqual(derived.successorPolicyBody.graph.maintenanceConfiguration, fakePolicy.graph.maintenanceConfiguration);
  const mirrorBinding = derived.successorPolicyBody.graph.applicationBindings.find(
    (b) => b.name === "COMMUNITY_MIRRORS_JSON",
  );
  assert.ok(mirrorBinding && typeof mirrorBinding.text === "string");
  assert.deepEqual(JSON.parse(mirrorBinding.text), [
    fx.priorMirrorCid,
    fx.activeMirrorCid,
    fx.rootCid,
  ]);

  // Another list changes nothing else that the site is reached or signed in by:
  // its https address, its allowed origins and its ingress do not come from it.
  const { applicationBindings: _next, releaseRoot: _root, schemaPath: _schema, migrationPlanFile: _plan, ...graphAfter } =
    derived.successorPolicyBody.graph;
  const { applicationBindings: _before, releaseRoot: _oldRoot, schemaPath: _oldSchema, migrationPlanFile: _oldPlan, ...graphBefore } =
    fakePolicy.graph;
  assert.deepEqual(graphAfter, graphBefore);
  assert.equal(derived.successorPolicyBody.origin, fakePolicy.origin);
  assert.deepEqual(derived.successorPolicyBody.ingress, fakePolicy.ingress);

  // Mismatched communityId in originalPlan.draft.enrollment.communityId is refused.
  const wrongCommunityPlan = {
    ...originalPlan,
    draft: {
      origin: CANONICAL_ORIGIN,
      enrollment: { communityId: OTHER_COMMUNITY_ID },
    },
  } as unknown as Web2InstallPlan;
  assert.throws(
    () =>
      deriveWeb2EnsMirrorSuccessorInputs(
        {
          sourceHead: "1".repeat(40),
          sourceTree: "2".repeat(40),
          installedReleaseRoot: "/opt/pirate/release-2",
          imageId: `sha256:${"3".repeat(64)}`,
          builtArtifacts: {
            files: { "app.js": "a".repeat(64) },
            sourceHashes: { "src.ts": "b".repeat(64) },
            execution: {
              serviceEntry: "deploy/linux/web2-service.ts",
              nodeBinary: "/usr/bin/node",
            } as never,
          },
          priorPolicy: fakePolicy,
          originalPlan: wrongCommunityPlan,
          successorContainers: [
            { key: "app", name: "pirate-app-2", configurationDigest: "c".repeat(64) },
          ],
          issuedAt: 1_765_000_000,
          expiresAt: 1_765_003_600,
        },
        admissionBody,
      ),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_ens_mirror_admission_pin_mismatch",
  );

  // Exclusive hosted-origin named mode refuses explicit ensMirrorAdmissionFile.
  const bootstrapBody = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    artifactDigest: "0x" + "1".repeat(64),
    sourceDigest: "0x" + "2".repeat(64),
  };
  const policyBody = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId: INSTALLATION_ID,
    origin: CANONICAL_ORIGIN,
    bootstrapArtifactDigest: bootstrapBody.artifactDigest,
    bootstrapSourceDigest: bootstrapBody.sourceDigest,
    graph: fakePolicy.graph,
    target: fakePolicy.target,
    ingress: fakePolicy.ingress,
  };
  await assert.rejects(
    () =>
      validateProductionWeb2BootstrapConfiguration(
        {
          schema: "pirate.production-web2-bootstrap/1",
          installationId: INSTALLATION_ID,
          controlDirectory: dir,
          bootstrap: signRecord(bootstrapBody, trust, privateKey),
          trust,
          bindingPolicy: signRecord(policyBody, trust, privateKey),
          keyAuthenticationFile: join(dir, "auth.key"),
          keyAgent: {
            socket: join(dir, "agent.sock"),
            web2SigningDirectory: dir,
          },
          managedInputsFile: join(dir, "managed.json"),
          managedInputsTrust: trust,
          rpcTransportUrl: RPC_URL,
          signingOrigin: CANONICAL_ORIGIN,
          wizardDirectory: dir,
          media: { keyRef: "media-key", keyGeneration: 1 },
          speech: { keyRef: "speech-key", keyGeneration: 1 },
          dns: { serverIpv4: "203.0.113.10" },
          canonicalIngress: { port: 8443, caFile: join(dir, "ca.pem") },
          ensMirrorAdmissionFile: admissionFile,
          wizard: {
            notice: "test",
            deployment: { ipfsGateways: [] },
            configuration: {},
            policy: {
              schema: "pirate.hosted-enrollment-policy/1",
              issuer: "0x1111111111111111111111111111111111111111",
              registrar: "0x2222222222222222222222222222222222222222",
              registrarRevision: 1,
              maxSafeBlockAgeSeconds: 300,
              deployment: {
                chainId: 6343,
                directory: "0x3333333333333333333333333333333333333333",
              },
              planTtlSeconds: 300,
              registrationTtlSeconds: 300,
              fundingCapWei: "1",
              topupCapWei: "1",
              topupWindowSeconds: 60,
              topupMaxCount: 1,
            },
          },
        },
        () => ({ expectedOrigin: CANONICAL_ORIGIN }) as never,
      ),
    /web2_ens_mirror_ordinary_web2_only/,
  );
});

test("UI helpers require check=found, publishedCid=checkedCid, and mirrorAdmission=admitted for Connected", async () => {
  const fx = await makeFixtureArtifacts();

  assert.equal(ensContentValue(fx.ipnsKey), `ipns://${fx.ipnsKey}`);

  const baseView = {
    state: "published" as const,
    ens: "harbor.eth",
    ipns: fx.ipnsKey,
    canonicalOrigin: CANONICAL_ORIGIN,
    checkedListener: {
      rootCid: fx.rootCid,
      carSha256: fx.carSha256,
      sourceCommit: SOURCE_COMMIT,
    },
    published: {
      ipns: fx.ipnsKey,
      rootCid: fx.rootCid,
      carSha256: fx.carSha256,
      sourceCommit: SOURCE_COMMIT,
      publishedAt: 1_765_000_000,
    },
    mirrorAdmission: "admitted" as const,
    check: { outcome: "found" as const, checkedAt: 1_765_000_010 },
    storageReady: true,
  };

  assert.equal(ensMirrorIsConnected(baseView), true);
  const shown = ensPageState(baseView);
  assert.deepEqual(shown, { name: "harbor.eth", content: `ipns://${fx.ipnsKey}`, check: "found" });
  assert.equal(ensPageState({ ...baseView, ens: null }), null, "a name is never entered here");
  assert.equal(ensPageState(null), null);

  // Pending mirror admission must NOT show Connected.
  const pendingMirror = { ...baseView, mirrorAdmission: "pending" as const };
  assert.equal(ensMirrorIsConnected(pendingMirror), false);
  assert.equal(ensPageState(pendingMirror)?.check, undefined);
  assert.equal(ensPageState(pendingMirror)?.blocked, "update-pending");

  // Published CID mismatch with newer checked CID must NOT show Connected.
  const outdatedPublish = {
    ...baseView,
    published: { ...baseView.published, rootCid: fx.priorMirrorCid },
  };
  assert.equal(ensMirrorIsConnected(outdatedPublish), false);
  assert.equal(ensPageState(outdatedPublish)?.check, undefined);
  assert.deepEqual(ensPageState(outdatedPublish)?.publishInput, {
    confirmPublish: true,
    expectedEns: "harbor.eth",
    expectedRootCid: fx.rootCid,
    expectedCarSha256: fx.carSha256,
  });

  // Stale (>168h, or >48h for pre-upgrade entries) publication evidence must NOT show Connected.
  const stalePublish = { ...baseView, publishedStale: true };
  assert.equal(ensMirrorIsConnected(stalePublish), false);
  assert.equal(ensPageState(stalePublish)?.check, undefined);
  assert.equal(ensPageState(stalePublish)?.publishInput?.expectedRootCid, fx.rootCid);
  assert.equal(ensRenewalAlert(stalePublish), "This name may no longer open your page.");

  // A record that points elsewhere is named and never blocks a publication.
  const elsewhere = ensPageState({ ...outdatedPublish, check: { outcome: "elsewhere", checkedAt: 1 } });
  assert.equal(elsewhere?.check, "elsewhere");
  assert.equal(elsewhere?.blocked, undefined);
  assert(elsewhere?.publishInput);
  for (const [change, blocked] of [
    [{ checkedListener: null }, "page-missing"],
    [{ storageReady: false }, "storage-missing"],
  ] as const) {
    const state = ensPageState({ ...stalePublish, ...change });
    assert.equal(state?.blocked, blocked);
    assert.equal(state?.publishInput, undefined);
  }

  // Non-stale automatic refresh retry surfaces a terse retry alert without losing Connected.
  const retryingPublish = {
    ...baseView,
    renewal: {
      lastAttemptAt: 1_765_090_000,
      lastSuccessAt: 1_765_000_000,
      lastFailureAt: 1_765_090_000,
      lastErrorCode: "ens_mirror_storage_auth_failed" as const,
      consecutiveFailures: 1,
      nextRetryAt: 1_765_090_300,
    },
  };
  assert.equal(ensMirrorIsConnected(retryingPublish), true);
  assert.equal(ensRenewalAlert(retryingPublish), ENS_FAILED.ens_mirror_storage_auth_failed);
});

test("unattended renewal requires prior explicit publish, refreshes at 24h under live admission, backs off on failure without hot loop, and catches up on restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-renewal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  const storage = makeIpnsCredential(SECRET_TOKEN);
  let nowSec = 1_765_000_000;
  let activeMirrors: string[] = [fx.activeMirrorCid];
  let createdKey = false;
  let pinnedRoot = false;
  let publishedPath = "";
  let loadCarCalls = 0;
  let checkEnsCalls = 0;
  let publishMode: "ok" | "drop" | "key_missing" | "key_mismatch" | "pin_missing" | "target_changed" = "ok";
  let leaseHeld = true;
  let admissionValid = true;

  const fakeFetcher: typeof fetch = async (input) => {
    const req = input instanceof Request ? input : new Request(input);
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (url.pathname === "/api/v0/key/list") {
        if (publishMode === "key_missing") return Response.json({ Keys: [] });
        if (publishMode === "key_mismatch") {
          return Response.json({ Keys: [{ Name: "community-listener", Id: fx.otherIpnsKey }] });
        }
        return Response.json({
          Keys: createdKey ? [{ Name: "community-listener", Id: fx.ipnsKey }] : [],
        });
      }
      if (url.pathname === "/api/v0/key/gen") {
        createdKey = true;
        return Response.json({ Name: "community-listener", Id: fx.ipnsKey });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        if (!pinnedRoot || publishMode === "pin_missing") {
          return Response.json({ Message: "path is not pinned", Type: "error" }, { status: 500 });
        }
        return Response.json({ Keys: { [fx.rootCid]: { Type: "recursive" } } });
      }
      if (url.pathname === "/api/v0/dag/import") {
        pinnedRoot = true;
        return new Response(
          JSON.stringify({ Root: { Cid: { "/": fx.rootCid }, PinErrorMsg: "" } }) + "\n",
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v0/name/resolve") {
        if (publishMode === "target_changed") {
          return Response.json({ Path: `/ipfs/${fx.priorMirrorCid}` });
        }
        return Response.json({ Path: publishedPath });
      }
      if (url.pathname === "/api/v0/name/publish") {
        assert.equal(url.searchParams.get("validity"), "168h");
        assert.equal(url.searchParams.has("lifetime"), false);
        assert.equal(url.searchParams.has("ttl"), false);
        if (publishMode === "drop") {
          throw new Error(`socket drop ${SECRET_TOKEN}`);
        }
        publishedPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: fx.ipnsKey, Value: publishedPath });
      }
    }
    if (url.origin === RPC_URL) {
      checkEnsCalls += 1;
      throw new Error("unattended renewal must never touch ENS RPC");
    }
    throw new Error(`unexpected fetch url: ${url.toString()}`);
  };

  const makeSetup = () =>
    createWeb2EnsMirrorSetup({
      directory: dir,
      lease: {
        async assertHeld() {
          if (!leaseHeld) throw new CommunityError("web2_service_lease_lost", 409);
        },
      },
      ipnsCredential: storage,
      checkedListener: {
        receipt: fx.receipt,
        async loadCar() {
          loadCarCalls += 1;
          return fx.car;
        },
      },
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
      mirrorAdmission: createOriginMirrorAdmissionVerifier({
        transport: async () =>
          Response.json({
            schema: "pirate.community-client-config/1",
            canonicalOrigin: CANONICAL_ORIGIN,
            communityId: COMMUNITY_ID,
            mirrors: activeMirrors,
          }),
        readConfiguredMirrors: async () => [fx.priorMirrorCid],
      }),
      verifyAdmission: async () => {
        if (!admissionValid) throw new CommunityError("web2_ens_mirror_admission_pin_mismatch", 409);
      },
      fetcher: fakeFetcher,
      clock: () => nowSec,
    });

  let setup = await makeSetup();

  // 1. Before initial explicit Wizard publish, unattended renewal MUST NOT publish or read storage token.
  const beforePublish = await setup.renewIfDue();
  assert.equal(beforePublish.outcome, "skipped");
  assert.equal(storage.useCount, 0);

  // Explicit operator consent & publish in Wizard.
  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  const pub = await setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  assert.equal(pub.state, "published");
  assert.equal(storage.useCount, 1);
  assert.equal(loadCarCalls, 1);

  // 2. Before 24h, renewal is not due.
  nowSec += IPNS_REFRESH_INTERVAL_SECONDS - 10;
  const notDue = await setup.renewIfDue();
  assert.equal(notDue.outcome, "not_due");
  assert.equal(storage.useCount, 1);

  // 3. At 24h, mirrorAdmission is still pending (activeMirrors lacks rootCid) -> refuses renewal without using token.
  nowSec += 10;
  const pendingSkip = await setup.renewIfDue();
  assert.equal(pendingSkip.outcome, "skipped");
  assert.equal(storage.useCount, 1);

  // 4. Admit mirror on live origin, then test signed admission mismatch & lease loss fail closed.
  activeMirrors = [fx.activeMirrorCid, fx.rootCid];
  admissionValid = false;
  const badAdmission = await setup.renewIfDue();
  assert.equal(badAdmission.outcome, "skipped");
  assert.equal(storage.useCount, 1);
  admissionValid = true;

  leaseHeld = false;
  const lostLease = await setup.renewIfDue();
  assert.equal(lostLease.outcome, "skipped");
  assert.equal(storage.useCount, 1);
  leaseHeld = true;

  // 5. Healthy 24h renewal succeeds atomically without re-reading CAR or calling ENS RPC.
  const renewed = await setup.renewIfDue();
  assert.equal(renewed.outcome, "renewed");
  assert.equal(storage.useCount, 2);
  assert.equal(loadCarCalls, 1);
  assert.equal(checkEnsCalls, 0);
  const afterRenew = await setup.read(fx.selection);
  assert.equal(afterRenew.published?.publishedAt, nowSec);
  assert.equal(afterRenew.publishedStale, false);
  assert.equal(afterRenew.renewal?.lastErrorCode, null);
  assert.equal(afterRenew.renewal?.consecutiveFailures, 0);

  // 6. Failure modes: lost reply, key missing, key mismatch, pin missing, target changed all fail truthfully & back off.
  const firstRenewAt = nowSec;
  nowSec += IPNS_REFRESH_INTERVAL_SECONDS;
  publishMode = "drop";
  const dropped = await setup.renewIfDue();
  assert.equal(dropped.outcome, "failed");
  assert.equal(dropped.errorCode, "ens_mirror_publish_unavailable");
  const afterDrop = await setup.read(fx.selection);
  assert.equal(afterDrop.published?.publishedAt, firstRenewAt);
  assert.equal(afterDrop.renewal?.consecutiveFailures, 1);
  assert.ok((afterDrop.renewal?.nextRetryAt ?? 0) > nowSec);

  // Immediate re-check before nextRetryAt must NOT hot-loop Filebase.
  const tokenCountBeforeBackoff = storage.useCount;
  const backedOff = await setup.renewIfDue();
  assert.equal(backedOff.outcome, "backoff");
  assert.equal(storage.useCount, tokenCountBeforeBackoff);

  // Advance past retry backoff -> key missing, key mismatch, pin missing, target changed all rejected.
  for (const [mode, expectedCode] of [
    ["key_missing", "ens_mirror_ipns_key_missing"],
    ["key_mismatch", "ens_mirror_ipns_key_custody_conflict"],
    ["pin_missing", "ens_mirror_publish_unavailable"],
    ["target_changed", "ens_mirror_publish_unavailable"],
  ] as const) {
    const view = await setup.read(fx.selection);
    nowSec = (view.renewal?.nextRetryAt ?? nowSec) + 1;
    publishMode = mode;
    const failed = await setup.renewIfDue();
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.errorCode, expectedCode);
    const updated = await setup.read(fx.selection);
    assert.equal(updated.published?.publishedAt, firstRenewAt);
  }

  // Advance past 48h since last confirmed 168h publish -> still fresh (not stale).
  nowSec = firstRenewAt + 48 * 60 * 60 + 1;
  const freshAt48h = await setup.read(fx.selection);
  assert.equal(freshAt48h.publishedStale, false);

  // Advance past 168h since last confirmed publish -> publishedStale is truthfully true!
  nowSec = firstRenewAt + IPNS_PUBLISH_TTL_SECONDS + 1;
  const staleView = await setup.read(fx.selection);
  assert.equal(staleView.publishedStale, true);
  assert.equal(ensMirrorIsConnected(staleView), false);

  // Ensure no secret token leaked into persisted journal.
  const persistedRaw = await readFile(join(dir, "web2-ens-mirror-original.json"), "utf8");
  assert.equal(persistedRaw.includes(SECRET_TOKEN), false);

  // 7. Restart on same directory with Filebase healthy -> startup catch-up renews immediately!
  publishMode = "ok";
  setup = await makeSetup();
  t.after(() => setup.stopRenewal());
  let catchupDone!: () => void;
  const catchup = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup catch-up timed out")), 3_000);
    catchupDone = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  setup.startRenewal({
    checkIntervalMs: 60_000,
    minDelayMs: 50,
    onTick(result) {
      if (result.outcome === "renewed") catchupDone();
    },
  });
  await catchup;
  await setup.stopRenewal();

  const recovered = await setup.read(fx.selection);
  assert.equal(recovered.published?.publishedAt, nowSec);
  assert.equal(recovered.publishedStale, false);
  assert.equal(recovered.renewal?.consecutiveFailures, 0);
  assert.equal(recovered.renewal?.lastErrorCode, null);
  assert.equal(checkEnsCalls, 0);
});

test("single-flight serializes unattended renewal with manual ens-publish, and host service stop drains before storage/lease disposal", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-service-drain-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  const { trust, privateKey } = makeTrustKeypair();
  const carFile = join(dir, "site.car");
  await writeFile(carFile, fx.car, { mode: 0o600 });
  const admissionFile = join(dir, "web2-ens-mirror-admission.json");
  const admissionBody: Web2EnsMirrorAdmission = {
    schema: "pirate.web2-ens-mirror-admission/1",
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
    receipt: fx.receipt,
    carFile,
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
  };
  await writeFile(
    admissionFile,
    JSON.stringify(signRecord(admissionBody, trust, privateKey)) + "\n",
    { mode: 0o600 },
  );

  let nowSec = 1_765_000_000;
  let storageClosed = false;
  let leaseDisposed = false;
  const order: string[] = [];

  let releaseInFlight!: () => void;
  let inFlightStarted!: () => void;
  const startedPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("in-flight renewal timed out")), 3_000);
    inFlightStarted = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseInFlight = resolve;
  });
  let blockNextRepublish = false;

  const provider: EnsListenerProvider = {
    async publishEnsListener() {
      return { ipns: fx.ipnsKey, rootCid: fx.rootCid };
    },
    async republishEnsListener() {
      assert.equal(storageClosed, false, "renewal must not run after storage closed");
      assert.equal(leaseDisposed, false, "renewal must not run after lease disposed");
      if (blockNextRepublish) {
        order.push("renewal-started");
        inFlightStarted();
        await releasePromise;
        order.push("renewal-finished");
      }
      return { ipns: fx.ipnsKey, rootCid: fx.rootCid };
    },
    async checkEnsContent() {
      return "found";
    },
  };

  const bindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId: INSTALLATION_ID,
    origin: CANONICAL_ORIGIN,
    generation: 1,
    bindingDirectory: dir,
    graph: {
      installationId: INSTALLATION_ID,
      applicationBindings: [
        {
          name: "COMMUNITY_MIRRORS_JSON",
          text: JSON.stringify([fx.priorMirrorCid, fx.rootCid]),
        },
      ],
    },
  } as unknown as Web2RuntimeBindingPolicy;

  const signedPolicy = signRecord(bindingPolicy, trust, privateKey);
  const serviceEns = await openInstalledCommunityEnsMirror(
    dir,
    {
      policy: signedPolicy,
      trust,
      lease: {
        installationId: INSTALLATION_ID,
        async assertHeld() {
          if (leaseDisposed) throw new CommunityError("web2_service_lease_lost", 409);
        },
        async record(phase: string) {
          order.push(phase);
        },
      } as never,
    },
    {
      admissionFile,
      canonicalIngress: { port: 8443, caFile: join(dir, "ca.pem") },
      provider,
      clientBootstrapTransport: async () =>
        Response.json({
          schema: "pirate.community-client-config/1",
          canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID,
          mirrors: [fx.priorMirrorCid, fx.rootCid],
        }),
      clock: () => nowSec,
      renewal: { checkIntervalMs: 60_000, minDelayMs: 20 },
    },
  );
  assert.ok(serviceEns);
  t.after(async () => {
    releaseInFlight();
    await serviceEns.close();
  });

  await writeFile(join(dir, "ens-mirror", "filebase-ipns.token"),
    randomBytes(32).toString("hex"), { mode: 0o600 });
  // Initial explicit publish via Wizard setup.
  await serviceEns.setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  await serviceEns.setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );

  // Advance 24h and start unattended host renewal (simulating runtime.close() / detached Wizard).
  nowSec += IPNS_REFRESH_INTERVAL_SECONDS;
  blockNextRepublish = true;
  serviceEns.start();
  await startedPromise;

  // Concurrent manual ens-publish MUST be serialized (rejected with web2_ens_mirror_busy 409).
  await assert.rejects(
    () =>
      serviceEns.setup.act(
        "ens-publish",
        {
          confirmPublish: true,
          expectedEns: "harbor.eth",
          expectedRootCid: fx.rootCid,
          expectedCarSha256: fx.carSha256,
        },
        fx.selection,
      ),
    /web2_ens_mirror_busy/,
  );

  // Begin host shutdown: serviceEns.close() MUST drain in-flight renewal BEFORE storage/lease disposal.
  let finalView: Awaited<ReturnType<typeof serviceEns.setup.read>> | undefined;
  const shutdownPromise = (async () => {
    await serviceEns.close();
    order.push("ens-closed");
    finalView = await serviceEns.setup.read(fx.selection);
    storageClosed = true;
    order.push("storage-closed");
    leaseDisposed = true;
    order.push("lease-disposed");
  })();

  releaseInFlight();
  await shutdownPromise;

  assert.deepEqual(order, [
    "ens-mirror-enabled",
    "renewal-started",
    "renewal-finished",
    "ens-closed",
    "storage-closed",
    "lease-disposed",
  ]);
  assert.equal(finalView?.published?.publishedAt, nowSec);
});

test("late manual ens-publish of the same already-published CID/IPNS rejects lost name/publish reply even with unchanged resolution", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-manual-repub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  const storage = makeIpnsCredential(SECRET_TOKEN);
  let nowSec = 1_765_000_000;
  let createdKey = false;
  let pinnedRoot = false;
  let publishedPath = "";
  let dropPublishReply = false;

  const setup = await createWeb2EnsMirrorSetup({
    directory: dir,
    ipnsCredential: storage,
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
    mirrorAdmission: createOriginMirrorAdmissionVerifier({
      transport: async () =>
        Response.json({
          schema: "pirate.community-client-config/1",
          canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID,
          mirrors: [fx.rootCid],
        }),
    }),
    fetcher: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/v0/key/list") {
        return Response.json({
          Keys: createdKey ? [{ Name: "community-listener", Id: fx.ipnsKey }] : [],
        });
      }
      if (url.pathname === "/api/v0/key/gen") {
        createdKey = true;
        return Response.json({ Name: "community-listener", Id: fx.ipnsKey });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        return pinnedRoot
          ? Response.json({ Keys: { [fx.rootCid]: { Type: "recursive" } } })
          : Response.json({ Message: "path is not pinned", Type: "error" }, { status: 500 });
      }
      if (url.pathname === "/api/v0/dag/import") {
        pinnedRoot = true;
        return new Response(
          JSON.stringify({ Root: { Cid: { "/": fx.rootCid }, PinErrorMsg: "" } }) + "\n",
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v0/name/publish") {
        assert.equal(url.searchParams.get("validity"), "168h");
        if (dropPublishReply) throw new Error(`lost reply ${SECRET_TOKEN}`);
        publishedPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: fx.ipnsKey, Value: publishedPath });
      }
      if (url.pathname === "/api/v0/name/resolve") {
        return Response.json({ Path: publishedPath });
      }
      throw new Error(`unexpected ${url.pathname}`);
    },
    clock: () => nowSec,
  });

  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  const first = await setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  assert.equal(first.state, "published");
  const firstAt = nowSec;

  // Late manual republish of same CID/IPNS with lost reply must NOT advance publishedAt.
  nowSec += IPNS_PUBLISH_TTL_SECONDS + 100;
  dropPublishReply = true;
  const second = await setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  assert.equal(second.state, "unavailable");
  const view = await setup.read(fx.selection);
  assert.equal(view.published?.publishedAt, firstAt);
  assert.equal(view.publishedStale, true);
});

test("IPNS validity is 168h with 24h daily refresh, and pre-upgrade 48h journal entries stay stale at 48h until first 168h write", async (t) => {
  assert.equal(IPNS_PUBLISH_TTL_SECONDS, 168 * 60 * 60);
  assert.equal(IPNS_REFRESH_INTERVAL_SECONDS, 24 * 60 * 60);

  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-legacy-ttl-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  const storage = makeIpnsCredential(SECRET_TOKEN);
  const legacyPublishedAt = 1_765_000_000;
  let nowSec = legacyPublishedAt + 48 * 60 * 60;
  let observedValidity: string | null = null;
  let publishedPath = `/ipfs/${fx.rootCid}`;

  // Seed a pre-upgrade journal without ttlSeconds (published under legacy 48h TTL).
  await writeFile(
    join(dir, "web2-ens-mirror-original.json"),
    JSON.stringify({
      schema: "pirate.web2-ens-mirror-original/1",
      revision: 2,
      communityId: COMMUNITY_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      ens: "harbor.eth",
      published: {
        ipns: fx.ipnsKey,
        rootCid: fx.rootCid,
        carSha256: fx.carSha256,
        sourceCommit: SOURCE_COMMIT,
        publishedAt: legacyPublishedAt,
      },
      check: { outcome: "found", checkedAt: legacyPublishedAt + 10 },
      renewal: null,
    }),
    { mode: 0o600 },
  );

  const setup = await createWeb2EnsMirrorSetup({
    directory: dir,
    ipnsCredential: storage,
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", expectedIpns: fx.ipnsKey, allowCreate: false },
    mirrorAdmission: createOriginMirrorAdmissionVerifier({
      transport: async () =>
        Response.json({
          schema: "pirate.community-client-config/1",
          canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID,
          mirrors: [fx.rootCid],
        }),
    }),
    fetcher: async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      if (url.pathname === "/api/v0/key/list") {
        return Response.json({
          Keys: [{ Name: "community-listener", Id: fx.ipnsKey }],
        });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        return Response.json({ Keys: { [fx.rootCid]: { Type: "recursive" } } });
      }
      if (url.pathname === "/api/v0/name/resolve") {
        return Response.json({ Path: publishedPath });
      }
      if (url.pathname === "/api/v0/name/publish") {
        observedValidity = url.searchParams.get("validity");
        publishedPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: fx.ipnsKey, Value: publishedPath });
      }
      throw new Error(`unexpected ${url.pathname}`);
    },
    clock: () => nowSec,
  });

  // Pre-upgrade journal entry without ttlSeconds is truthfully stale at 48h.
  const preUpgradeView = await setup.read(fx.selection);
  assert.equal(preUpgradeView.publishedStale, true);
  assert.equal(ensMirrorIsConnected(preUpgradeView), false);

  // First successful renewal writes 168h validity and persists ttlSeconds=168h.
  const renewed = await setup.renewIfDue();
  assert.equal(renewed.outcome, "renewed");
  assert.equal(observedValidity, "168h");
  const renewedAt = nowSec;

  // At 48h + 1s after the 168h renewal, it is still fresh (not stale).
  nowSec = renewedAt + 48 * 60 * 60 + 1;
  const at48h = await setup.read(fx.selection);
  assert.equal(at48h.publishedStale, false);

  // At 168h after the 168h renewal, it becomes stale.
  nowSec = renewedAt + 168 * 60 * 60;
  const at168h = await setup.read(fx.selection);
  assert.equal(at168h.publishedStale, true);
});

test("persists createdIpns on key/gen so retries after dag/import or name/publish failure recover without ens_key_label_occupied lockout", async (t) => {
  const fx = await makeFixtureArtifacts();
  const publishBody = {
    confirmPublish: true,
    expectedEns: "harbor.eth",
    expectedRootCid: fx.rootCid,
    expectedCarSha256: fx.carSha256,
  };

  // 1. Transient dag/import failure after key/gen -> createdIpns persisted under lease -> restart & retry succeeds.
  const dirImport = await mkdtemp(join(tmpdir(), "wizard-ens-recover-import-"));
  t.after(() => rm(dirImport, { recursive: true, force: true }));
  const storageImport = makeIpnsCredential(SECRET_TOKEN);
  let keyExists = false;
  let pinnedRoot = false;
  let failImport = true;
  let genCalls = 0;
  let leaseChecks = 0;
  let publishedPath = "";

  const makeImportSetup = () =>
    createWeb2EnsMirrorSetup({
      directory: dirImport,
      lease: {
        async assertHeld() {
          leaseChecks += 1;
        },
      },
      ipnsCredential: storageImport,
      checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
      mirrorAdmission: createOriginMirrorAdmissionVerifier({
        transport: async () =>
          Response.json({
            schema: "pirate.community-client-config/1",
            canonicalOrigin: CANONICAL_ORIGIN,
            communityId: COMMUNITY_ID,
            mirrors: [fx.rootCid],
          }),
      }),
      fetcher: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.pathname === "/api/v0/key/list") {
          return Response.json({
            Keys: keyExists ? [{ Name: "community-listener", Id: fx.ipnsKey }] : [],
          });
        }
        if (url.pathname === "/api/v0/key/gen") {
          genCalls += 1;
          keyExists = true;
          return Response.json({ Name: "community-listener", Id: fx.ipnsKey });
        }
        if (url.pathname === "/api/v0/pin/ls") {
          return pinnedRoot
            ? Response.json({ Keys: { [fx.rootCid]: { Type: "recursive" } } })
            : Response.json({ Message: "path is not pinned", Type: "error" }, { status: 500 });
        }
        if (url.pathname === "/api/v0/dag/import") {
          if (failImport) return new Response("gateway timeout", { status: 504 });
          pinnedRoot = true;
          return new Response(
            JSON.stringify({ Root: { Cid: { "/": fx.rootCid }, PinErrorMsg: "" } }) + "\n",
            { status: 200 },
          );
        }
        if (url.pathname === "/api/v0/name/publish") {
          publishedPath = url.searchParams.get("arg") ?? "";
          return Response.json({ Name: fx.ipnsKey, Value: publishedPath });
        }
        if (url.pathname === "/api/v0/name/resolve") {
          return Response.json({ Path: publishedPath });
        }
        throw new Error(`unexpected ${url.pathname}`);
      },
    });

  const setup1 = await makeImportSetup();
  await setup1.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  const leaseChecksBeforePublish = leaseChecks;
  const failedImport = await setup1.act("ens-publish", publishBody, fx.selection);
  assert.deepEqual(failedImport, {
    action: "ens-publish",
    state: "unavailable",
    errorCode: "ens_mirror_publish_unavailable",
  });
  assert.equal(genCalls, 1);
  assert.ok(leaseChecks > leaseChecksBeforePublish + 1);

  const rawJournal = await readFile(join(dirImport, "web2-ens-mirror-original.json"), "utf8");
  assert.equal(rawJournal.includes(SECRET_TOKEN), false);
  const parsedJournal = JSON.parse(rawJournal) as { createdIpns?: string; published: unknown };
  assert.equal(parsedJournal.createdIpns, fx.ipnsKey);
  assert.equal(parsedJournal.published, null);

  const idleView = await setup1.read(fx.selection);
  assert.equal(idleView.state, "idle");
  assert.equal(idleView.ipns, null);

  // Conflicting ensConfig.expectedIpns against persisted createdIpns refuses before loadCar/useToken.
  let conflictLoadCar = 0;
  const conflictStorage = makeIpnsCredential(SECRET_TOKEN);
  const conflicted = await createWeb2EnsMirrorSetup({
    directory: dirImport,
    ipnsCredential: conflictStorage,
    checkedListener: {
      receipt: fx.receipt,
      async loadCar() {
        conflictLoadCar += 1;
        return fx.car;
      },
    },
    ensConfig: {
      rpcUrl: RPC_URL,
      keyLabel: "community-listener",
      expectedIpns: fx.otherIpnsKey,
      allowCreate: false,
    },
  });
  const conflictRes = await conflicted.act("ens-publish", publishBody, fx.selection);
  assert.deepEqual(conflictRes, {
    action: "ens-publish",
    state: "unavailable",
    errorCode: "ens_mirror_ipns_key_custody_conflict",
  });
  assert.equal(conflictLoadCar, 0);
  assert.equal(conflictStorage.useCount, 0);

  // Restart with original allowCreate=true config and retry -> pins createdIpns, sets allowCreate=false, succeeds.
  failImport = false;
  const restarted = await makeImportSetup();
  const recovered = await restarted.act("ens-publish", publishBody, fx.selection);
  assert.equal(recovered.action, "ens-publish");
  assert.equal(recovered.state, "published");
  assert.equal(recovered.ipns, fx.ipnsKey);
  assert.equal(genCalls, 1);

  // 2. Transient name/publish failure after lost key/gen reply recovery -> retry succeeds without re-running key/gen.
  const dirPublish = await mkdtemp(join(tmpdir(), "wizard-ens-recover-publish-"));
  t.after(() => rm(dirPublish, { recursive: true, force: true }));
  let pubKeyExists = false;
  let pubPinned = false;
  let failNamePublish = true;
  let pubGenCalls = 0;
  let pubPath = "";

  const setupPublish = await createWeb2EnsMirrorSetup({
    directory: dirPublish,
    ipnsCredential: makeIpnsCredential(SECRET_TOKEN),
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
    mirrorAdmission: createOriginMirrorAdmissionVerifier({
      transport: async () =>
        Response.json({
          schema: "pirate.community-client-config/1",
          canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID,
          mirrors: [fx.rootCid],
        }),
    }),
    fetcher: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/v0/key/list") {
        return Response.json({
          Keys: pubKeyExists ? [{ Name: "community-listener", Id: fx.ipnsKey }] : [],
        });
      }
      if (url.pathname === "/api/v0/key/gen") {
        pubGenCalls += 1;
        pubKeyExists = true;
        throw new Error("socket drop");
      }
      if (url.pathname === "/api/v0/pin/ls") {
        return pubPinned
          ? Response.json({ Keys: { [fx.rootCid]: { Type: "recursive" } } })
          : Response.json({ Message: "path is not pinned", Type: "error" }, { status: 500 });
      }
      if (url.pathname === "/api/v0/dag/import") {
        pubPinned = true;
        return new Response(
          JSON.stringify({ Root: { Cid: { "/": fx.rootCid }, PinErrorMsg: "" } }) + "\n",
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v0/name/publish") {
        if (failNamePublish) return new Response("gateway timeout", { status: 504 });
        pubPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: fx.ipnsKey, Value: pubPath });
      }
      if (url.pathname === "/api/v0/name/resolve") {
        if (!pubPath) {
          return Response.json({ Message: "could not resolve name", Type: "error" }, { status: 500 });
        }
        return Response.json({ Path: pubPath });
      }
      throw new Error(`unexpected ${url.pathname}`);
    },
  });

  await setupPublish.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  const failedPub = await setupPublish.act("ens-publish", publishBody, fx.selection);
  assert.deepEqual(failedPub, {
    action: "ens-publish",
    state: "unavailable",
    errorCode: "ens_mirror_publish_unavailable",
  });
  assert.equal(pubGenCalls, 1);

  failNamePublish = false;
  const retriedPub = await setupPublish.act("ens-publish", publishBody, fx.selection);
  assert.equal(retriedPub.action, "ens-publish");
  assert.equal(retriedPub.state, "published");
  assert.equal(retriedPub.ipns, fx.ipnsKey);
  assert.equal(pubGenCalls, 1);

  // 3. Pre-existing key not created by this installation still refuses with custody conflict and does not persist createdIpns.
  const dirOccupied = await mkdtemp(join(tmpdir(), "wizard-ens-occupied-"));
  t.after(() => rm(dirOccupied, { recursive: true, force: true }));
  let occupiedGenCalls = 0;
  const setupOccupied = await createWeb2EnsMirrorSetup({
    directory: dirOccupied,
    ipnsCredential: makeIpnsCredential(SECRET_TOKEN),
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
    fetcher: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/v0/key/list") {
        return Response.json({
          Keys: [{ Name: "community-listener", Id: fx.otherIpnsKey }],
        });
      }
      if (url.pathname === "/api/v0/key/gen") {
        occupiedGenCalls += 1;
      }
      throw new Error(`unexpected ${url.pathname}`);
    },
  });
  await setupOccupied.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  const occupiedOutcome = await setupOccupied.act("ens-publish", publishBody, fx.selection);
  assert.deepEqual(occupiedOutcome, {
    action: "ens-publish",
    state: "unavailable",
    errorCode: "ens_mirror_ipns_key_custody_conflict",
  });
  assert.equal(occupiedGenCalls, 0);
  const occupiedJournal = JSON.parse(
    await readFile(join(dirOccupied, "web2-ens-mirror-original.json"), "utf8"),
  ) as { createdIpns?: string | null };
  assert.equal(occupiedJournal.createdIpns ?? null, null);
});

test("act('ens-publish') calls verifyAdmission before loadCar and ipnsCredential.useIpnsToken, failing closed on tampered or removed admission", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-verify-adm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);

  const fx = await makeFixtureArtifacts();
  const publishBody = {
    confirmPublish: true,
    expectedEns: "harbor.eth",
    expectedRootCid: fx.rootCid,
    expectedCarSha256: fx.carSha256,
  };

  // 1. Direct verifyAdmission refusal prevents loadCar and useToken.
  let loadCarCalls = 0;
  const storage = makeIpnsCredential(SECRET_TOKEN);
  const setup = await createWeb2EnsMirrorSetup({
    directory: dir,
    ipnsCredential: storage,
    checkedListener: {
      receipt: fx.receipt,
      async loadCar() {
        loadCarCalls += 1;
        return fx.car;
      },
    },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
    verifyAdmission: async () => {
      throw new CommunityError("web2_ens_mirror_admission_pin_mismatch", 409);
    },
  });
  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  await assert.rejects(
    () => setup.act("ens-publish", publishBody, fx.selection),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_ens_mirror_admission_pin_mismatch",
  );
  assert.equal(loadCarCalls, 0);
  assert.equal(storage.useCount, 0);

  // 2. Production disk admission removed after open fails closed before useToken.
  const prodDir = await mkdtemp(join(tmpdir(), "wizard-ens-prod-adm-"));
  t.after(() => rm(prodDir, { recursive: true, force: true }));
  await chmod(prodDir, 0o700);
  const { trust, privateKey } = makeTrustKeypair();
  const carFile = join(prodDir, "site.car");
  await writeFile(carFile, fx.car, { mode: 0o600 });
  const admissionFile = join(prodDir, "web2-ens-mirror-admission.json");
  const admissionBody: Web2EnsMirrorAdmission = {
    schema: "pirate.web2-ens-mirror-admission/1",
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
    receipt: fx.receipt,
    carFile,
    ensConfig: {
      rpcUrl: RPC_URL,
      keyLabel: "community-listener",
      expectedIpns: fx.ipnsKey,
      allowCreate: false,
    },
  };
  await writeFile(
    admissionFile,
    JSON.stringify(signRecord(admissionBody, trust, privateKey)) + "\n",
    { mode: 0o600 },
  );
  const prodPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId: INSTALLATION_ID,
    origin: CANONICAL_ORIGIN,
    generation: 1,
    bindingDirectory: prodDir,
    graph: {
      installationId: INSTALLATION_ID,
      applicationBindings: [],
    },
  } as unknown as Web2RuntimeBindingPolicy;

  let providerCalls = 0;
  const prodMirror = await openProductionWeb2EnsMirror({
    wizardDirectory: prodDir,
    admissionFile,
    trust,
    installationId: INSTALLATION_ID,
    bindingPolicy: prodPolicy,
    canonicalIngress: { port: 8443, caFile: join(prodDir, "ca.pem") },
    lease: { assertHeld: async () => {} } as never,
    provider: {
      async publishEnsListener() {
        providerCalls++;
        throw new Error("provider must not run after admission removal");
      },
      async checkEnsContent() {
        return "missing";
      },
    },
  });
  assert.ok(prodMirror);
  const projection = randomBytes(32).toString("hex");
  await writeFile(join(prodDir, "ens-mirror", "filebase-ipns.token"), projection, { mode: 0o600 });
  await prodMirror.act("ens-select", { ens: "harbor.eth" }, fx.selection);

  // Both refusals must identify the admission even with a usable projection.
  const tamperedBody: Web2EnsMirrorAdmission = {
    ...admissionBody,
    ensConfig: {
      ...admissionBody.ensConfig,
      expectedIpns: fx.otherIpnsKey,
    },
  };
  await writeFile(
    admissionFile,
    JSON.stringify(signRecord(tamperedBody, trust, privateKey)) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    () => prodMirror.act("ens-publish", publishBody, fx.selection),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_ens_mirror_admission_pin_mismatch",
  );
  assert.equal(providerCalls, 0);

  await rm(admissionFile);
  await assert.rejects(
    () => prodMirror.act("ens-publish", publishBody, fx.selection),
    (err: unknown) =>
      err instanceof Error && "code" in err && err.code === "ENOENT" &&
      "path" in err && err.path === admissionFile && !err.message.includes(projection),
  );
  assert.equal(providerCalls, 0);
});

test("only refusals that prove nothing was published are named, and every other error stays unconfirmed", () => {
  for (const [code, blocked] of [
    ["ens_mirror_credential_unavailable", "storage-missing"],
    ["media_storage_unavailable", "storage-missing"],
    ["ens_mirror_car_digest_mismatch", "page-missing"],
    ["ens_mirror_receipt_selection_mismatch", "page-missing"],
    ["ens_mirror_name_changed", "page-missing"],
    ["web2_ens_mirror_admission_pin_mismatch", "page-missing"],
    ["web2_ens_mirror_live_community_required", "not-set-up"],
    // Another publication may be running, or the reply may be lost.
    ["web2_ens_mirror_busy", undefined],
    ["ens_mirror_provider_response_invalid", undefined],
    ["unmapped_code", undefined],
    [undefined, undefined],
  ] as const) assert.equal(ensRefusal(code), blocked, String(code));
});

test("a name signed at host setup replaces a saved one and cannot be changed in the Wizard", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-fixed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fx = await makeFixtureArtifacts();
  const open = (ens?: string) =>
    createWeb2EnsMirrorSetup({
      directory: dir,
      ipnsCredential: makeIpnsCredential(SECRET_TOKEN),
      checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "listener", allowCreate: true, ...(ens ? { ens } : {}) },
      mirrorAdmission: { checkAdmission: async () => ({ state: "admitted" }) },
      fetcher: async () => {
        throw new Error("no request expected");
      },
    });
  // A host without a fixed name keeps the name that its owner saved.
  const earlier = await open();
  await earlier.act("ens-select", { ens: "earlier-test.eth" }, fx.selection);
  assert.equal((await (await open()).read(fx.selection)).ens, "earlier-test.eth");

  const fixed = await open("community-test.eth");
  assert.equal((await fixed.read(fx.selection)).ens, "community-test.eth");
  const refused = (code: string) => (error: unknown) => error instanceof CommunityError && error.code === code;
  await assert.rejects(fixed.act("ens-select", { ens: "other-test.eth" }, fx.selection), refused("ens_mirror_name_fixed"));
  await assert.rejects(
    fixed.act("ens-publish", { confirmPublish: true, expectedEns: "earlier-test.eth", expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256 }, fx.selection),
    refused("ens_mirror_name_changed"),
  );
  assert.equal((await fixed.read(fx.selection)).ens, "community-test.eth");
  // The signed text must be the name itself.
  for (const ens of ["Community-Test.eth", " community-test.eth", "community-test.com", ""])
    await assert.rejects(async () => createWeb2EnsMirrorSetup({
      directory: dir,
      ipnsCredential: makeIpnsCredential(SECRET_TOKEN),
      checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "listener", allowCreate: true, ens },
    }), CommunityError, ens);
});

test("HTTP 400 IPNS quota surfaces ens_mirror_ipns_quota_exceeded and exact publish/renewal alerts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-quota-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await makeFixtureArtifacts();
  const storage = makeIpnsCredential("filebase-fixture-token-quota-test");
  let listCalls = 0;

  const setup = await createWeb2EnsMirrorSetup({
    directory: dir,
    ipnsCredential: storage,
    checkedListener: { receipt: fx.receipt, loadCar: async () => fx.car },
    ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
    mirrorAdmission: createOriginMirrorAdmissionVerifier({
      transport: async () =>
        Response.json({
          schema: "pirate.community-client-config/1",
          canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID,
          mirrors: [fx.rootCid],
        }),
    }),
    fetcher: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/v0/key/list") {
        listCalls += 1;
        return Response.json({ Keys: [] });
      }
      if (url.pathname === "/api/v0/key/gen") {
        return Response.json(
          {
            Message: "You've reached the maximum number of names for your plan.",
            Code: 1,
            Type: "error",
          },
          { status: 400 },
        );
      }
      throw new Error(`unexpected ${url.pathname}`);
    },
    clock: () => 1_765_000_000,
  });

  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  const outcome = await setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "harbor.eth",
      expectedRootCid: fx.rootCid,
      expectedCarSha256: fx.carSha256,
    },
    fx.selection,
  );
  assert.deepEqual(outcome, {
    action: "ens-publish",
    state: "unavailable",
    errorCode: "ens_mirror_ipns_quota_exceeded",
  });
  assert.equal(listCalls, 1);
  if (outcome.action === "ens-publish" && outcome.state === "unavailable") {
    assert.equal(ENS_FAILED[outcome.errorCode], "Filebase allows no further name on this plan.");
  }

  const parsedRenewal = parseRenewalState({
    lastAttemptAt: 1_765_090_000,
    lastSuccessAt: 1_765_000_000,
    lastFailureAt: 1_765_090_000,
    lastErrorCode: "ens_mirror_ipns_quota_exceeded",
    consecutiveFailures: 1,
    nextRetryAt: 1_765_090_300,
  });
  assert.equal(parsedRenewal.lastErrorCode, "ens_mirror_ipns_quota_exceeded");

  const baseView = {
    state: "published" as const,
    ens: "harbor.eth",
    ipns: fx.ipnsKey,
    canonicalOrigin: CANONICAL_ORIGIN,
    checkedListener: {
      rootCid: fx.rootCid,
      carSha256: fx.carSha256,
      sourceCommit: SOURCE_COMMIT,
    },
    published: {
      ipns: fx.ipnsKey,
      rootCid: fx.rootCid,
      carSha256: fx.carSha256,
      sourceCommit: SOURCE_COMMIT,
      publishedAt: 1_765_000_000,
    },
    renewal: parsedRenewal,
    mirrorAdmission: "admitted" as const,
    check: { outcome: "found" as const, checkedAt: 1_765_000_010 },
    storageReady: true,
  };
  assert.equal(
    ensRenewalAlert({ ...baseView, publishedStale: true }),
    "This name may no longer open your page. Filebase allows no further name on this plan.",
  );
  // The validity line says it already, so only the reason is left.
  assert.equal(
    ensRenewalAlert({ ...baseView, publishedStale: true, validForSeconds: 0 }),
    "Filebase allows no further name on this plan.",
  );
  assert.equal(
    ensRenewalAlert({ ...baseView, publishedStale: false }),
    "Filebase allows no further name on this plan.",
  );
});

test("after an upgrade the published page is renewed until the owner publishes the new one", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-successor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fx = await makeFixtureArtifacts(),
    car = new TextEncoder().encode("fixture-checked-listener-car-bytes-v2"),
    next: CheckedListenerReceipt = {
      ...fx.receipt,
      sourceCommit: "abcdef1234567890abcdef1234567890abcdef12",
      rootCid: CID.createV1(0x70, await sha256.digest(car)).toString(),
      carSha256: createHash("sha256").update(car).digest("hex"),
    },
    day = 86_400;
  let now = 1_765_000_000,
    signed: string[] | undefined = [fx.rootCid],
    refuse = false;
  const published: string[] = [],
    renewed: string[] = [],
    provider: EnsListenerProvider = {
      async publishEnsListener({ rootCid }) {
        if (refuse) throw new Error("ens_ipns_resolve_mismatch");
        published.push(rootCid);
        return { ipns: fx.ipnsKey, rootCid };
      },
      async republishEnsListener({ rootCid, expectedIpns }) {
        assert.equal(expectedIpns, fx.ipnsKey);
        renewed.push(rootCid);
        return { ipns: fx.ipnsKey, rootCid };
      },
      async checkEnsContent() {
        throw new Error("renewal asks no chain");
      },
    };
  const open = (receipt: CheckedListenerReceipt, bytes: Uint8Array, withList = true) =>
    createWeb2EnsMirrorSetup({
      directory: dir,
      ipnsCredential: makeIpnsCredential(SECRET_TOKEN),
      checkedListener: { receipt, loadCar: async () => bytes },
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true, ens: "harbor.eth" },
      mirrorAdmission: { checkAdmission: async ({ rootCid }) =>
        ({ state: signed?.includes(rootCid) ? "admitted" : "pending" }) },
      ...(withList ? { signedMirrors: async () => {
        if (!signed) throw new Error("policy unreadable");
        return signed;
      } } : {}),
      provider,
      clock: () => now,
    });
  const publish = (setup: Awaited<ReturnType<typeof open>>, receipt: CheckedListenerReceipt) =>
    setup.act("ens-publish", { confirmPublish: true, expectedEns: "harbor.eth",
      expectedRootCid: receipt.rootCid, expectedCarSha256: receipt.carSha256 }, fx.selection);

  const before = await open(fx.receipt, fx.car);
  assert.equal((await before.read(fx.selection)).validForSeconds, undefined);
  assert.equal((await publish(before, fx.receipt)).state, "published");

  // The upgrade: the new page is installed, and the signed list names both.
  signed = [fx.rootCid, next.rootCid];
  const after = await open(next, car);
  for (let n = 1; n <= 8; n++) {
    now += day;
    assert.equal((await after.renewIfDue()).outcome, "renewed", `day ${n}`);
  }
  assert.deepEqual(renewed, Array(8).fill(fx.rootCid));
  assert.deepEqual(published, [fx.rootCid], "nothing was published without the owner");
  const waiting = await after.read(fx.selection);
  assert.equal(waiting.published?.rootCid, fx.rootCid);
  assert.equal(waiting.checkedListener?.rootCid, next.rootCid);
  assert.equal(waiting.validForSeconds, IPNS_PUBLISH_TTL_SECONDS);

  // The record did not read back as the new page, so the old one still counts.
  refuse = true;
  assert.equal((await publish(after, next)).state, "unavailable");
  refuse = false;
  now += day;
  await after.renewIfDue();
  assert.equal(renewed.at(-1), fx.rootCid);

  // Neither the saved state alone nor an unreadable policy renews a page.
  now += day;
  const count = renewed.length;
  assert.equal((await (await open(next, car, false)).renewIfDue()).outcome, "skipped");
  for (const list of [[next.rootCid], undefined]) {
    signed = list;
    assert.deepEqual(await after.renewIfDue(), { outcome: "skipped", reason: "receipt_mismatch" });
  }
  assert.equal(renewed.length, count);
  now += 7 * day;
  assert.equal((await after.read(fx.selection)).validForSeconds, 0);

  signed = [fx.rootCid, next.rootCid];
  assert.equal((await publish(after, next)).state, "published");
  renewed.length = 0;
  for (let n = 0; n < 2; n++) {
    now += day;
    assert.equal((await after.renewIfDue()).outcome, "renewed");
  }
  assert.deepEqual(renewed, [next.rootCid, next.rootCid]);
});

test("a full list drops our own oldest page first and never a page in use", async () => {
  const pages = await Promise.all(Array.from({ length: 20 }, async (_, n) =>
    CID.createV1(0x70, await sha256.digest(new TextEncoder().encode(`page-${n}`))).toString()));
  const full = pages.slice(0, 16), next = pages[16]!, installed = full[15]!, published = full[0]!;
  const without = (...gone: string[]) => [...full.filter((page) => !gone.includes(page)), next];

  // One old page of ours goes, although the owner's addresses are older.
  assert.deepEqual(mirrorsForNewPage(full, [installed, published], next, [full[7]!, installed, published]), without(full[7]!));
  // Two of ours: the list decides which is older, not the order of the records.
  assert.deepEqual(mirrorsForNewPage(full, [installed], next, [full[9]!, full[4]!]), without(full[4]!));
  // Only the owner's addresses are left, so the oldest of them goes.
  assert.deepEqual(mirrorsForNewPage(full, [installed, published], next, [installed, published]), without(full[1]!));
  // Two places are needed: ours first, then the owner's.
  assert.deepEqual(mirrorsForNewPage(full, [pages[17]!], next, [full[5]!]),
    [...full.filter((page) => page !== full[5] && page !== full[0]), pages[17], next]);
  // With room, or with the same page again, everything stays as it was.
  assert.deepEqual(mirrorsForNewPage(full.slice(0, 15), [published], next, full), [...full.slice(0, 15), next]);
  assert.deepEqual(mirrorsForNewPage(full, [installed], installed, full), full);
  assert.deepEqual(mirrorsForNewPage([], [], next, []), [next]);

  // Many upgrades in a row, with the first page still the published one and one
  // address of the owner that stays all the time.
  const owner = pages[1]!;
  let list = [pages[0]!, owner];
  for (let n = 2; n < pages.length; n++) {
    const before = n === 2 ? pages[0]! : pages[n - 1]!;
    list = mirrorsForNewPage(list, [before, pages[0]!], pages[n]!, pages.filter((page) => page !== owner));
    assert.ok(list.length <= 16);
    for (const page of [pages[0]!, owner, before, pages[n]!]) assert.ok(list.includes(page));
  }
});
