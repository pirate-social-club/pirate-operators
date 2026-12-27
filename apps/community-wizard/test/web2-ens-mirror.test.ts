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
import { filebasePinLs, filebaseUnresolved } from "../../../test/fixtures/filebase-pin-ls.ts";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
import { enrollmentTypedData, planDocument, policyHash } from "../../../packages/community/hosted-enrollment.ts";
import { checkedHostedPreparation } from "../../../packages/community-setup/hosted-enrollment-client.ts";
import { createWeb2Journal, web2Wire } from "../server/web2-journal.ts";
import { prepareWeb2WizardRegistration } from "../server/web2-publishing-setup.ts";
import { createWeb2Setup, type Web2ActionView } from "../server/web2-setup.ts";
import { CommunityError, hashText } from "../../../packages/community/common.ts";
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

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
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
  let admissionUnavailable = false;
  let providerCalls = 0;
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
        return filebasePinLs(url, pinnedRoot ? [fx.rootCid] : []);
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
        // The pointer changes while admitted. The site drops the root
        // before the Wizard can report the post-write admission.
        assert(activeMirrors.includes(fx.rootCid));
        publishedPath = url.searchParams.get("arg") ?? "";
        activeMirrors = [fx.activeMirrorCid];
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
        assert.equal(call.to.toLowerCase(), "0xeeeeeeee14d718c2b47d9923deab1335e144eeee");
        const encoded = encodeFunctionResult({
          abi: UNIVERSAL_RESOLVER_ABI,
          functionName: "resolve",
          result: [
            encodeFunctionResult({ abi: RESOLVER_ABI, functionName: "contenthash", result: ensContenthash }),
            RESOLVER_ADDRESS,
          ],
        });
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: encoded });
      }
    }

    throw new Error(`unexpected fetch url: ${url.toString()}`);
  };

  const mirrorAdmission = createOriginMirrorAdmissionVerifier({
    transport: async (req) => {
      assert.equal(new URL(req.url).pathname, "/.well-known/pirate-client.json");
      if (admissionUnavailable) return new Response(null, { status: 503 });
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
      fetcher: async (input, init) => {
        providerCalls++;
        return fakeFetcher(input, init);
      },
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

  for (const offline of [false, true]) {
    admissionUnavailable = offline;
    await assert.rejects(setup.act("ens-publish", {
      confirmPublish: true, expectedEns: "harbor.eth", expectedRootCid: fx.rootCid, expectedCarSha256: fx.carSha256,
    }, fx.selection), /ens_mirror_admission_required/);
    assert.equal(storage.useCount, 0);
    assert.equal(providerCalls, 0);
    assert.equal(publishedPath, "");
  }
  admissionUnavailable = false;
  activeMirrors = [fx.activeMirrorCid, fx.rootCid];
  assert.equal((await setup.read(fx.selection)).mirrorAdmission, "admitted");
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
    assert.equal(ENS_FAILED[classified], "This Filebase account didn’t publish this name.");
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
    mirrorAdmission: { checkAdmission: async () => ({ state: "admitted" }) },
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
  const unavailable = ensPageState({ ...baseView, published: null, mirrorAdmission: "unavailable" });
  assert.equal(unavailable?.blocked, "update-pending");
  assert.equal(unavailable?.publishInput, undefined);
  assert.equal(ensRefusal("ens_mirror_admission_required"), "update-pending");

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
  assert.equal(
    ensRenewalAlert(stalePublish),
    "This name may no longer open your page.",
  );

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
  assert.equal(ensPageState(retryingPublish)?.attention, undefined);

  // Once it keeps failing, the owner is told what to do and can publish the same page again.
  const failing = (consecutiveFailures: number) => ({
    ...retryingPublish,
    renewal: { ...retryingPublish.renewal, lastErrorCode: "ens_mirror_publish_unavailable" as const, consecutiveFailures },
  });
  assert.equal(ensPageState(failing(2))?.renewal, "The last renewal failed. The server tries again.");
  assert.equal(ensPageState(failing(2))?.publishInput, undefined);
  const repeated = ensPageState(failing(3));
  assert.equal(repeated?.attention, true);
  assert.equal(repeated?.renewal, "Couldn’t renew it.");
  assert.equal(repeated?.publishInput?.expectedRootCid, fx.rootCid);
  // It never offers to publish while something blocks that.
  const blockedToo = ensPageState({ ...failing(3), storageReady: false });
  assert.equal(blockedToo?.attention, true);
  assert.equal(blockedToo?.publishInput, undefined);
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
  let providerCalls = 0;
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
        return filebasePinLs(url, pinnedRoot && publishMode !== "pin_missing" ? [fx.rootCid] : []);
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
      fetcher: async (input, init) => {
        providerCalls++;
        return fakeFetcher(input, init);
      },
      clock: () => nowSec,
    });

  let setup = await makeSetup();

  // 1. Before initial explicit Wizard publish, unattended renewal MUST NOT publish or read storage token.
  const beforePublish = await setup.renewIfDue();
  assert.equal(beforePublish.outcome, "skipped");
  assert.equal(storage.useCount, 0);

  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);
  await assert.rejects(setup.act("ens-publish", {
    confirmPublish: true, expectedEns: "harbor.eth", expectedRootCid: fx.rootCid, expectedCarSha256: fx.carSha256,
  }, fx.selection), /ens_mirror_admission_required/);
  assert.equal(storage.useCount, 0);
  assert.equal(providerCalls, 0);
  assert.equal(loadCarCalls, 0);

  // Admit the first write. Losing admission later must still block renewal.
  activeMirrors = [fx.activeMirrorCid, fx.rootCid];
  assert.equal((await setup.read(fx.selection)).mirrorAdmission, "admitted");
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

  // 3. At 24h the root has left the running list. No token use.
  activeMirrors = [fx.activeMirrorCid];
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

  // A conflicting preflight needs the owner even when the original target returns.
  publishMode = "ok";
  const reopened = await makeSetup();
  assert.deepEqual(await reopened.renewIfDue(), { outcome: "skipped", reason: hold });
  const page = ensPageState(await reopened.read(fx.selection));
  assert.equal(page?.publishInput?.expectedRootCid, fx.rootCid);
  assert.equal((await reopened.act("ens-publish", { ...page?.publishInput }, fx.selection)).state, "published");

  // 7. A later outage without a conflict still permits immediate startup catch-up.
  nowSec += IPNS_PUBLISH_TTL_SECONDS + 1;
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
        return filebasePinLs(url, pinnedRoot ? [fx.rootCid] : []);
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
  let siteAnswers = true;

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
      transport: async () => {
        if (!siteAnswers) throw new Error("fixture outage");
        return Response.json({
          schema: "pirate.community-client-config/1",
          canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID,
          mirrors: [fx.rootCid],
        });
      },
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

  // A renewal that is skipped records no failure. The owner still sees it after
  // two days, five days before the name stops opening.
  siteAnswers = false;
  nowSec = renewedAt + 48 * 60 * 60 - 1;
  assert.deepEqual(await setup.renewIfDue(), { outcome: "skipped", reason: "origin_unavailable" });
  assert.equal(ensPageState(await setup.read(fx.selection))?.renewal, undefined);
  nowSec = renewedAt + 48 * 60 * 60 + 1;
  const at48h = await setup.read(fx.selection);
  assert.equal(at48h.publishedStale, false);
  assert.equal(at48h.renewal?.consecutiveFailures, 0);
  const overdue = ensPageState(at48h);
  assert.equal(overdue?.attention, true);
  assert.match(overdue?.renewal ?? "", /wasn’t renewed for two days/);
  assert(overdue?.publishInput);

  // The site answers again: the next check renews by itself and the warning ends.
  siteAnswers = true;
  assert.equal((await setup.renewIfDue()).outcome, "renewed");
  const recovered = ensPageState(await setup.read(fx.selection));
  assert.equal(recovered?.attention, undefined);
  assert.equal(recovered?.renewal, undefined);
  const renewedAgainAt = nowSec;

  // At 168h after the 168h renewal, it becomes stale.
  nowSec = renewedAgainAt + 168 * 60 * 60;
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
          return filebasePinLs(url, pinnedRoot ? [fx.rootCid] : []);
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
        return filebasePinLs(url, pubPinned ? [fx.rootCid] : []);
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
          return filebaseUnresolved();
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
    mirrorAdmission: { checkAdmission: async () => ({ state: "admitted" }) },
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

test("a site makes its key once, and another storage never gets a second one", async (t) => {
  const fx = await makeFixtureArtifacts();
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-account-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const publishBody = {
    confirmPublish: true,
    expectedEns: "harbor.eth",
    expectedRootCid: fx.rootCid,
    expectedCarSha256: fx.carSha256,
  };
  // Two Filebase accounts. Each makes its own key for the same label.
  const makeAccount = (ipns: string) => ({ ipns, full: false, key: false, pinned: false, generated: 0, publishes: 0, path: "" });
  const first = { ...makeAccount(fx.ipnsKey), full: true };
  const second = makeAccount(fx.otherIpnsKey);
  let account = first;
  let failPublish = true;
  const open = () => createWeb2EnsMirrorSetup({
    directory: dir,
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
      switch (url.pathname) {
        case "/api/v0/key/list":
          return Response.json({ Keys: account.key ? [{ Name: "community-listener", Id: account.ipns }] : [] });
        case "/api/v0/key/gen":
          if (account.full)
            return Response.json(
              { Message: "You've reached the maximum number of names for your plan.", Code: 1, Type: "error" },
              { status: 400 },
            );
          account.generated += 1;
          account.key = true;
          return Response.json({ Name: "community-listener", Id: account.ipns });
        case "/api/v0/pin/ls":
          return filebasePinLs(url, account.pinned ? [fx.rootCid] : []);
        case "/api/v0/dag/import":
          account.pinned = true;
          return new Response(JSON.stringify({ Root: { Cid: { "/": fx.rootCid }, PinErrorMsg: "" } }) + "\n");
        case "/api/v0/name/publish":
          if (failPublish) return new Response("gateway timeout", { status: 504 });
          account.publishes += 1;
          account.path = url.searchParams.get("arg") ?? "";
          return Response.json({ Name: account.ipns, Value: account.path });
        case "/api/v0/name/resolve":
          return account.path
            ? Response.json({ Path: account.path })
            : filebaseUnresolved();
        default:
          throw new Error(`unexpected ${url.pathname}`);
      }
    },
  });
  let setup = await open();
  const publish = () => setup.act("ens-publish", publishBody, fx.selection);
  const failed = (errorCode: string) => ({ action: "ens-publish", state: "unavailable", errorCode });
  await setup.act("ens-select", { ens: "harbor.eth" }, fx.selection);

  // The plan is full, and then it is not. The key is made, and publishing fails.
  assert.deepEqual(await publish(), failed("ens_mirror_ipns_quota_exceeded"));
  first.full = false;
  assert.deepEqual(await publish(), failed("ens_mirror_publish_unavailable"));
  assert.deepEqual([first.generated, first.publishes], [1, 0]);

  // Another storage is refused, however often the owner presses, also after a
  // restart. Nothing is written there.
  account = second;
  assert.deepEqual(await publish(), failed("ens_mirror_ipns_key_missing"));
  assert.deepEqual(await publish(), failed("ens_mirror_ipns_key_missing"));
  setup = await open();
  assert.deepEqual(await publish(), failed("ens_mirror_ipns_key_missing"));
  assert.deepEqual([second.generated, second.pinned, second.publishes], [0, false, 0]);

  // The right storage goes on with the first key.
  account = first;
  failPublish = false;
  const published = await publish();
  assert.equal(published.state, "published");
  assert.equal(published.ipns, fx.ipnsKey);
  assert.deepEqual([first.generated, first.publishes], [1, 1]);

  // The same holds once the name is published.
  account = second;
  assert.deepEqual(await publish(), failed("ens_mirror_ipns_key_missing"));
  assert.deepEqual([second.generated, second.publishes], [0, 0]);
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
    assert.equal(ENS_FAILED[outcome.errorCode], "Your Filebase plan has no names left.");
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
    "This name may no longer open your page. Your Filebase plan has no names left.",
  );
  assert.equal(
    ensRenewalAlert({ ...baseView, publishedStale: false }),
    "Your Filebase plan has no names left.",
  );
});

test("origin mirror admission verifier marks its loopback client-config probe with X-Pirate-Ens-Mirror", async () => {
  const fx = await makeFixtureArtifacts();
  let seenHeader: string | null = null;
  const verifier = createOriginMirrorAdmissionVerifier({
    transport: async (request) => {
      seenHeader = request.headers.get("X-Pirate-Ens-Mirror");
      return Response.json({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: CANONICAL_ORIGIN,
        communityId: COMMUNITY_ID,
        mirrors: [fx.rootCid],
      });
    },
  });
  const result = await verifier.checkAdmission({
    origin: CANONICAL_ORIGIN,
    communityId: COMMUNITY_ID,
    rootCid: fx.rootCid,
  });
  assert.equal(seenHeader, "1");
  assert.equal(result.state, "admitted");
});

// Offline failures to cover: authorizing the installed root instead of the
// published one, stale or missing policy pins, identity drift, unresolved or
// changed pointers, and writes crossing a timeout, failed save or restart.
async function waitingPage(t: test.TestContext, create = false, firstFailure?: "lost reply" | "not applied" | "unpublished") {
  const directory = await mkdtemp(join(tmpdir(), "ens-wait-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fx = await makeFixtureArtifacts();
  const { trust, privateKey } = makeTrustKeypair();
  const a = fx.rootCid, b = fx.priorMirrorCid;
  const ens = "community-test.eth", keyLabel = "community-listener";
  const publisherCustody = { keyReference: "fixture", generation: 1, publisher: "0x" + "12".repeat(20) };
  async function page(rootCid: string, label: string, changes: Partial<Web2EnsMirrorAdmission> = {}) {
    const car = rootCid === a ? fx.car :
      new TextEncoder().encode(rootCid === b ? "prior-mirror-v0" : "active-mirror-v0");
    const carFile = join(directory, label + ".car");
    await writeFile(carFile, car, { mode: 0o600 });
    const admission: Web2EnsMirrorAdmission = {
      schema: "pirate.web2-ens-mirror-admission/1", installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN, carFile,
      receipt: { ...fx.receipt, rootCid, carSha256: createHash("sha256").update(car).digest("hex") },
      ensConfig: { ens, keyLabel, rpcUrl: RPC_URL, ...(create && rootCid === a
        ? { allowCreate: true } : { allowCreate: false, expectedIpns: fx.ipnsKey }) },
      ...changes,
    };
    const admissionFile = join(directory, label + ".json");
    const bytes = JSON.stringify(signRecord(admission, trust, privateKey));
    await writeFile(admissionFile, bytes, { mode: 0o600 });
    const policy = {
      schema: "pirate.web2-runtime-binding-policy/1", installationId: INSTALLATION_ID,
      origin: CANONICAL_ORIGIN, publisherCustody, generation: rootCid === a ? 1 : 2,
      ensMirrorAdmissionSha256: createHash("sha256").update(bytes).digest("hex"),
    } as Web2RuntimeBindingPolicy;
    return { admission, car, admissionFile, policy: signRecord(policy, trust, privateKey) };
  }
  const first = await page(a, "a"), second = await page(b, "b");
  const writes: string[] = [], reads: string[] = [], unexpected: string[] = [];
  const journalPath = join(directory, "web2-ens-mirror-original.json");
  const journal = () => readFile(journalPath, "utf8");
  const remote = {
    publishReply: undefined as (() => Response) | undefined,
    proposal: firstFailure === "unpublished", interrupt: false, interrupted: false,
    absentKey: undefined as string | undefined, onPinCheck: () => {},
    target: null as string | null, listed: [a, b], now: 1_765_000_000, key: !create,
    pins: new Set([a, b, fx.activeMirrorCid]), imports: [] as string[],
    resolve: undefined as (() => Response | undefined) | undefined,
    unavailable: false, lease: true, wrongReply: false, keyId: fx.ipnsKey, onWrite: async (_root: string) => {},
  };
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === RPC_URL && input instanceof Request) {
      const { id, method } = await input.json() as { id: number; method: string };
      const result = method === "eth_chainId" ? "0x1" : method === "eth_getBlockByNumber"
        ? { number: "0x1400000", hash: SAFE_BLOCK_HASH }
        : encodeFunctionResult({
            abi: UNIVERSAL_RESOLVER_ABI, functionName: "resolve",
            result: [encodeFunctionResult({
              abi: RESOLVER_ABI, functionName: "contenthash", result: encodeIpnsContenthash(fx.ipnsKey),
            }), RESOLVER_ADDRESS],
          });
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    const arg = url.searchParams.get("arg");
    switch (url.pathname) {
      case "/api/v0/key/list":
        return Response.json({ Keys: remote.key ? [{ Name: keyLabel, Id: remote.keyId }] : [] });
      case "/api/v0/key/gen":
        if (remote.key || arg !== keyLabel) break;
        remote.key = true;
        return Response.json({ Name: keyLabel, Id: fx.ipnsKey });
      case "/api/v0/pin/ls":
        remote.onPinCheck();
        return filebasePinLs(url, remote.pins);
      case "/api/v0/dag/import": {
        if (!(input instanceof Request) || url.searchParams.get("pin-roots") !== "true") break;
        const file = (await input.formData()).get("file");
        if (!(file instanceof Blob) || await file.text() !== "prior-mirror-v0") break;
        remote.imports.push(b);
        remote.pins.add(b);
        return Response.json({ Root: { Cid: { "/": b }, PinErrorMsg: "" } });
      }
      case "/api/v0/name/resolve":
        if (arg !== "/ipns/" + fx.ipnsKey || url.searchParams.get("nocache") !== "true") break;
        reads.push(remote.target ?? "unresolved");
        const reply = remote.resolve?.();
        if (reply) return reply;
        if (remote.unavailable) return new Response(null, { status: 503 });
        return remote.target ? Response.json({ Path: "/ipfs/" + remote.target }) : filebaseUnresolved();
      case "/api/v0/name/publish": {
        if (!arg?.startsWith("/ipfs/") || url.searchParams.get("key") !== keyLabel) break;
        const root = arg.slice(6);
        writes.push(root);
        await remote.onWrite(root);
        if (remote.publishReply) return remote.publishReply();
        remote.target = root;
        return Response.json({ Name: remote.wrongReply ? fx.otherIpnsKey : fx.ipnsKey, Value: arg });
      }
    }
    unexpected.push(url.pathname);
    throw new Error("unexpected_request");
  };
  t.after(() => { assert.deepEqual(unexpected, []); });
  const open = (installed = second, retained: typeof first | null = first) => {
    const inputs = {
      directory, ipnsCredential: makeIpnsCredential(SECRET_TOKEN), fetcher,
      syntheticFirstWrite: remote.proposal ? {
        authoritativeAbsence: async () => remote.absentKey === undefined ? undefined :
          { kind: "authoritative-absence" as const, ipns: remote.absentKey },
      } : undefined,
      lease: { async assertHeld() {
        if (!remote.lease) throw new Error("lease_lost");
        if (remote.interrupt && JSON.parse(await journal()).pendingWrite) {
          remote.interrupted = true;
          throw new Error("interrupted after reservation");
        }
      } },
      clock: () => remote.now,
      checkedListener: { receipt: installed.admission.receipt, loadCar: async () => installed.car },
      ensConfig: installed.admission.ensConfig,
      listenerPolicies: { trust, installed, retained: retained ?? undefined },
      mirrorAdmission: createOriginMirrorAdmissionVerifier({
        transport: async () => Response.json({
          schema: "pirate.community-client-config/1", canonicalOrigin: CANONICAL_ORIGIN,
          communityId: COMMUNITY_ID, mirrors: remote.listed,
        }),
        readConfiguredMirrors: async () => [a, b],
      }),
    };
    return createWeb2EnsMirrorSetup(inputs);
  };
  const publish = (setup: Awaited<ReturnType<typeof open>>, target = second) =>
    setup.act("ens-publish", {
      confirmPublish: true, expectedEns: ens, expectedRootCid: target.admission.receipt.rootCid,
      expectedCarSha256: target.admission.receipt.carSha256,
    }, fx.selection);
  if (firstFailure === "unpublished") {
    remote.target = create ? null : b;
  } else if (firstFailure) {
    if (!create && firstFailure === "not applied") remote.target = b;
    remote.onWrite = async root => {
      if (firstFailure === "lost reply") remote.target = root;
      throw new Error("first publish timed out");
    };
    assert.equal((await publish(await open(first), first)).state, "unavailable");
    remote.onWrite = async () => {};
  } else {
    assert.equal((await publish(await open(first), first)).state, "published");
  }
  assert.deepEqual(writes, firstFailure === "unpublished" ? [] : [a]);
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  reads.length = 0;
  return { directory, fx, a, b, open, publish, writes, reads, remote, first, second, page, journal, journalPath,
    policy: (body: Web2RuntimeBindingPolicy) => signRecord(body, trust, privateKey) };
}

test("a waiting page leaves the listed publication renewable across restart until confirmed", async (t) => {
  const { fx, a, b, open, publish, writes, remote, second, policy } = await waitingPage(t, true);
  remote.listed = [b];
  assert.deepEqual(await (await open()).renewIfDue(), { outcome: "skipped", reason: "mirror_pending" });
  assert.deepEqual(writes, [a]);
  remote.listed = [a];
  for (let day = 0; day < 9; day++) {
    const setup = await open({ ...second, policy: policy({ ...second.policy.body, generation: 2 + day }) });
    assert.equal((await setup.renewIfDue()).outcome, "renewed");
    const view = await setup.read(fx.selection);
    assert.equal(view.published?.rootCid, a);
    assert.equal(view.published?.ipns, fx.ipnsKey);
    assert.equal(view.checkedListener?.rootCid, b);
    assert.equal(view.mirrorAdmission, "pending");
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  }
  assert.deepEqual(writes, Array(10).fill(a));
  remote.listed = [a, b];
  assert.equal((await publish(await open())).state, "published");
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  remote.listed = [b];
  assert.equal((await (await open()).renewIfDue()).outcome, "renewed");
  assert.deepEqual(writes, [...Array(10).fill(a), b, b]);
});

test("waiting renewal and the confirmed switch need a fresh exact old target", async (t) => {
  const { a, b, fx, remote, open, reads, writes, publish, first } = await waitingPage(t);
  const expected = [a];
  for (const target of [null, b, fx.activeMirrorCid, a]) {
    remote.target = target;
    remote.unavailable = target === a;
    const setup = await open();
    const before = reads.length;
    assert.equal((await setup.renewIfDue()).outcome, "failed");
    assert.ok(reads.length > before);
    if (target === b || target === fx.activeMirrorCid) {
      await assert.rejects(publish(setup), new RegExp(hold));
      remote.target = a;
      await assert.rejects(publish(await open()), new RegExp(hold));
      assert.deepEqual(await (await open()).renewIfDue(), { outcome: "skipped", reason: hold });
      assert.deepEqual(writes, expected);
      assert.equal((await publish(await open(first), first)).state, "published");
      expected.push(a);
    } else {
      assert.equal((await publish(setup)).state, "unavailable");
    }
    assert.deepEqual(writes, expected);
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  }
  remote.unavailable = false;
  assert.equal((await (await open()).renewIfDue()).outcome, "renewed");
  assert.deepEqual(writes, [...expected, a]);
});

test("waiting renewal checks both policy pins, saved identity and the retained archive", async (t) => {
  const { a, b, open, page, remote, first, second, writes, fx, policy } = await waitingPage(t);
  const config = second.admission.ensConfig;
  const old = first.policy.body;
  for (const [installed, retained] of [
    [await page(b, "other-name", { ensConfig: { ...config, ens: "other-test.eth" } }), first],
    [await page(b, "other-key", { ensConfig: { ...config, expectedIpns: fx.otherIpnsKey } }), first],
    [await page(b, "other-label", { ensConfig: { ...config, keyLabel: "other-label" } }), first],
    [await page(b, "create", { ensConfig: { ...config, allowCreate: true } }), first],
    [second, { ...first, policy: policy({ ...old, installationId: "different" }) }],
    [second, { ...first, policy: policy({ ...old, origin: "https://other.invalid" }) }],
    [second, await page(a, "other-community", {
      receipt: { ...fx.receipt, expectedCommunityId: OTHER_COMMUNITY_ID },
    })],
    [second, { ...first, policy: policy({ ...old, ensMirrorAdmissionSha256: "0".repeat(64) }) }],
    [second, { ...first, policy: policy({ ...old, publisherCustody: { ...old.publisherCustody!, generation: 2 } }) }],
    [second, await page(a, "other-manifest", {
      receipt: { ...fx.receipt, releaseManifestSha256: "e".repeat(64) },
    })],
    [{ ...second, policy: first.policy }, first],
  ] as const) {
    assert.notEqual((await (await open(installed, retained)).renewIfDue()).outcome, "renewed");
  }
  assert.equal((await (await open()).renewIfDue()).outcome, "renewed");
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  await writeFile(first.admission.carFile, "damaged");
  assert.notEqual((await (await open()).renewIfDue()).outcome, "renewed");
  await writeFile(first.admission.carFile, first.car);
  const setup = await open();
  await writeFile(first.admissionFile, "damaged");
  assert.notEqual((await setup.renewIfDue()).outcome, "renewed");
  assert.deepEqual(writes, [a, a]);
});

const hold = "ens_mirror_write_unconfirmed_check_provider";
// A first write may land without a reply. A retry must neither overwrite a
// different target nor infer success from resolution or create another key.
for (const create of [false, true]) {
  test(`lost first Publish on a ${create ? "new" : "reused"} key requires the exact target on retry`, async t => {
    const { a, b, first, remote, journal, open, publish, writes, reads } = await waitingPage(t, create, "lost reply");
    const lost = JSON.parse(await journal());
    assert.equal(lost.published, null);
    assert.equal(lost.publicationPin, undefined);
    assert.equal(lost.pendingWrite.rootCid, a);
    assert.equal(remote.target, a);
    for (const target of [b, null]) {
      remote.target = target;
      const retry = await open(first);
      const result = await publish(retry, first);
      assert.deepEqual(writes, [a], "retry must not overwrite a changed or unresolved target");
      assert.equal(result.state, "unavailable");
      assert.equal(reads.at(-1), target ?? "unresolved");
      assert.deepEqual(JSON.parse(await journal()), lost);
    }
    // A missing pin must not trigger an archive import over a changed target.
    remote.pins.delete(a);
    remote.target = b;
    assert.equal((await publish(await open(first), first)).state, "unavailable");
    assert.deepEqual(writes, [a]);
    assert.deepEqual(remote.imports, []);
    remote.pins.add(a);
    remote.target = a;
    assert.deepEqual(await (await open(first)).renewIfDue(), { outcome: "skipped", reason: "not_published" });
    assert.equal((await publish(await open(first), first)).state, "published");
    assert.deepEqual(writes, [a, a]);
    assert.deepEqual(JSON.parse(await journal()).pendingWrite, { ...lost.pendingWrite, refreshed: true });
    assert.equal((await (await open(first)).renewIfDue()).outcome, "not_due");
  });

  // A timeout before application looks like a lost reply. Even a missing
  // record cannot prove that a reserved write is safe to repeat.
  test(`an unapplied first Publish on a ${create ? "new" : "reused"} key stays held until A resolves`, async t => {
    const { a, b, fx, first, remote, journal, open, publish, writes, reads } = await waitingPage(t, create, "not applied");
    const reserved = await journal();
    assert.equal(JSON.parse(reserved).pendingWrite.ipns, fx.ipnsKey);
    assert.equal(JSON.parse(reserved).createdIpns, create ? fx.ipnsKey : undefined);
    assert.equal(remote.target, create ? null : b);
    for (const reply of [undefined, filebaseUnresolved,
      () => Response.json({ Type: "error", Message: "IPNS record not found" }, { status: 404 }),
      () => Response.json({ Type: "error", Message: "IPNS record expired" }, { status: 404 }),
      () => new Response(null, { status: 503 })]) {
      remote.resolve = reply;
      const before = reads.length;
      const retry = await open(first);
      assert.equal((await publish(retry, first)).state, "unavailable");
      assert.ok(reads.length > before);
      assert.deepEqual(await retry.renewIfDue(), { outcome: "skipped", reason: "not_published" });
      assert.deepEqual(writes, [a]);
      assert.equal(await journal(), reserved);
    }
    remote.resolve = undefined;
    remote.target = a;
    const recovered = await open(first);
    assert.equal((await recovered.read(fx.selection)).published, null);
    assert.equal((await publish(recovered, first)).state, "published");
    assert.deepEqual(writes, [a, a]);
    assert.equal((await (await open(first)).read(fx.selection)).published?.ipns, fx.ipnsKey);
  });
}

// The proposal is confined to this synthetic transport. A saved intent is
// neither a publication nor permission to retry after observing a third page.
for (const create of [false, true]) {
  test(`first reservation survives interruption before dispatch on a ${create ? "new" : "reused"} key`, async t => {
    const { fx, a, b, first, open, journal, remote, publish, writes } = await waitingPage(t, create, "unpublished");
    const setup = await open(first);
    if (create) remote.absentKey = fx.ipnsKey;
    remote.interrupt = true;
    await publish(setup, first).catch(error => assert.match(error.message, /interrupted/));
    assert.deepEqual(writes, [], "nothing dispatched after losing the lease");
    assert.ok(remote.interrupted);
    const reserved = JSON.parse(await journal());
    assert.equal(reserved.published, null);
    assert.equal(reserved.pendingWrite.ipns, fx.ipnsKey);
    assert.equal(reserved.pendingWrite.rootCid, a);
    assert.ok((await journal()).includes(create ? "authoritative-absence" : b));
    remote.interrupt = false;
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    const retry = await open(first);
    assert.deepEqual(await retry.renewIfDue(), { outcome: "skipped", reason: "not_published" });
    assert.equal((await retry.read(fx.selection)).published, null);
    assert.deepEqual(writes, []);
    if (create) {
      remote.absentKey = undefined;
      assert.equal((await publish(retry, first)).state, "unavailable");
      remote.absentKey = fx.otherIpnsKey;
      assert.equal((await publish(retry, first)).state, "unavailable");
      remote.absentKey = fx.ipnsKey;
    }
    assert.equal((await publish(await open(first), first)).state, "published");
    assert.deepEqual(writes, [a]);
    assert.equal((await (await open(first)).read(fx.selection)).published?.ipns, fx.ipnsKey);
  });
}

test("losing first-page admission during provider preflight leaves the existing target alone", async t => {
  const { b, first, open, remote, publish, writes } = await waitingPage(t, false, "unpublished");
  remote.onPinCheck = () => { remote.listed = [b]; };
  await assert.rejects(publish(await open(first), first), /ens_mirror_admission_required/);
  assert.deepEqual(writes, []);
  assert.equal(remote.target, b);
});

async function firstTimeout(t: test.TestContext, applied = false) {
  const fixture = await waitingPage(t, false, "unpublished");
  const { first, open, publish, remote, writes, a, journal } = fixture;
  let atDispatch = "";
  remote.onWrite = async root => {
    atDispatch = await journal();
    if (applied) remote.target = root;
    throw new Error("lost first reply");
  };
  assert.equal((await publish(await open(first), first)).state, "unavailable");
  assert.deepEqual(writes, [a]);
  assert.equal(atDispatch, await journal());
  assert.equal(JSON.parse(atDispatch).published, null);
  remote.onWrite = async () => {};
  return fixture;
}

test("first reservation permits only explicit confirmation after a lost reply", async t => {
  const { a, b, fx, first, open, journal, publish, writes, remote, policy, page } = await firstTimeout(t, true);
  assert.equal(remote.target, a);
  const saved = await journal();
  assert.ok(saved.includes(b), "starting CID missing at dispatch");
  assert.deepEqual(await (await open(first)).renewIfDue(), { outcome: "skipped", reason: "not_published" });
  await assert.rejects(publish(await open()), new RegExp(hold));
  const config = first.admission.ensConfig;
  for (const changed of [
    { ...first, policy: policy({ ...first.policy.body, generation: 3 }) },
    await page(a, "renamed", { ensConfig: { ...config, ens: "other-test.eth" } }),
    await page(a, "replacement", { ensConfig: { ...config, expectedIpns: fx.otherIpnsKey } }),
    await page(a, "different", { receipt: { ...fx.receipt, sourceCommit: "c".repeat(40) } }),
  ]) {
    const setup = await open(changed);
    await assert.rejects(setup.act("ens-publish", {
      confirmPublish: true, expectedEns: changed.admission.ensConfig.ens, expectedRootCid: a,
      expectedCarSha256: changed.admission.receipt.carSha256,
    }, fx.selection), /verify_published_admission|unconfirmed/);
  }
  await writeFile(first.admission.carFile, "damaged");
  await assert.rejects(publish(await open(first), first), /verify_published_admission/);
  await writeFile(first.admission.carFile, first.car);
  remote.keyId = fx.otherIpnsKey;
  assert.equal((await publish(await open(first), first)).state, "unavailable");
  remote.keyId = fx.ipnsKey;
  assert.equal(await journal(), saved);
  assert.deepEqual(writes, [a]);
  assert.equal((await publish(await open(first), first)).state, "published");
  assert.deepEqual(writes, [a, a]);
  assert.equal((await (await open(first)).read(fx.selection)).published?.rootCid, a);
});

const uncertainTargets = [
  () => { throw new Error("timeout"); }, filebaseUnresolved,
  () => new Response(null, { status: 503 }),
  () => Response.json({ Message: "IPNS record expired", Type: "error" }, { status: 404 }),
  () => Response.json({ Message: "IPNS record not found", Type: "error" }, { status: 404 }),
  () => Response.json({ Path: null }), () => Response.json({ Path: "/ipfs/invalid" }),
];

// The installed Wizard must not forget a contradictory reply, promote a
// timeout to success, adopt an ambiguous target or reuse a prior confirmation.
// Seed only the running community. Reopen both journals for each owner action.
async function installedWizard(t: test.TestContext, create = false) {
  const fixture = await waitingPage(t, create, "unpublished");
  const { first, remote, open, directory } = fixture;
  remote.proposal = false;
  const inputs = await wizardInputs();
  const { policy, configuration, deployment: template } = inputs;
  const clock = () => remote.now;
  const request = { name: "Test community", origin: CANONICAL_ORIGIN,
    controller: ("0x" + "4".repeat(40)) as Hex, publisher: ("0x" + "12".repeat(20)) as Hex };
  const { plan, deployment } = await prepareWeb2WizardRegistration(
    policy, configuration, template, request, COMMUNITY_KEY, INSTALLATION_ID);
  const store = await createWeb2Journal(directory, policy, INSTALLATION_ID, clock);
  const enrollmentId = hashText("hosted-enrollment:" + plan.commitment);
  const expiresAt = clock() + policy.challengeSeconds;
  const schema = "pirate.hosted-enrollment/1";
  const typedData = web2Wire(enrollmentTypedData({ schema, id: enrollmentId, plan, expiresAt,
    inviteId: null, allowanceId: null, policyHash: policyHash(policy), noticeSha256: policy.noticeSha256 }));
  const prepared = checkedHostedPreparation({ schema, enrollmentId, expiresAt, typedData }, plan, policy, clock());
  Object.assign(store.journal, { request, plan: web2Wire(planDocument(plan)), deployment, prepared,
    controllerSignature: "0x01", phase: "running" });
  const identity = { planId: "web2-" + enrollmentId.slice(2), planDigest: "1".repeat(64), installationId: INSTALLATION_ID };
  await store.save({ ...store.journal, installDraft: store.enrollmentDraft(),
    installPlan: { ...identity, binding: { planId: identity.planId, generation: 1, durableScope: "2".repeat(64),
      releaseArtifactDigest: COMMUNITY_ID, releaseSourceDigest: enrollmentId, targetDigest: "3".repeat(64),
      hostFingerprint: "offline" },
      summary: { ...request, communityId: COMMUNITY_ID, registrationTransaction: null,
        verifiedListing: false, namesEnabled: false, learningEnabled: false, danceEnabled: false } },
    observation: { ...identity, state: "running" } });

  async function restart(installed = first) {
    const ensMirror = await open(installed, null);
    const wizard = await createWeb2Setup(directory, { ...inputs, hostInstallationId: INSTALLATION_ID, clock, ensMirror });
    t.after(() => wizard.settled());
    const publish = async (changes: object = {}) => {
      const result: Web2ActionView = await wizard.send("ens-publish", {
        revision: wizard.snapshot().revision, confirmPublish: true, expectedEns: installed.admission.ensConfig.ens,
        expectedRootCid: installed.admission.receipt.rootCid, expectedCarSha256: installed.admission.receipt.carSha256,
        ...changes,
      });
      assert.ok(result.outcome?.action === "ens-publish");
      return result.outcome.state;
    };
    return { wizard, publish, renew: () => ensMirror.renewIfDue() };
  }
  return { ...fixture, restart };
}

test("same-key publish reply naming C instead of A permanently disqualifies B after restart", async t => {
  const { a, b, first, fx, open, publish, remote, writes, reads } = await waitingPage(t, false, "unpublished");
  remote.publishReply = () => Response.json({ Name: fx.ipnsKey, Value: "/ipfs/" + fx.activeMirrorCid });
  assert.equal((await publish(await open(first), first)).state, "unavailable");
  assert.deepEqual(reads, [b, b]);
  remote.publishReply = undefined;
  remote.target = b;
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  const reopened = await open(first);
  assert.deepEqual(await reopened.renewIfDue(), { outcome: "skipped", reason: "not_published" });
  const retry = await publish(reopened, first);
  assert.deepEqual(writes, [a], "a contradictory reply must survive restart with B visible");
  assert.equal(retry.state, "unavailable");
});

for (const failure of ["not applied", "lost reply", "third reply", "third read", "malformed reply"] as const) {
  test(`installed Wizard requires fresh owner confirmation after ${failure}`, async t => {
    const { a, b, fx, restart, remote, writes, reads, journal } = await installedWizard(t);
    const conflict = failure === "third reply" || failure === "third read";
    if (failure === "third reply" || failure === "malformed reply") {
      remote.publishReply = () => Response.json({ Name: fx.ipnsKey,
        Value: "/ipfs/" + fx.activeMirrorCid + (conflict ? "" : "/extra") });
    } else {
      remote.onWrite = async root => {
        if (failure === "lost reply") remote.target = root;
        throw new Error("timeout");
      };
    }
    assert.equal(await (await restart()).publish(), "unavailable");
    assert.deepEqual(writes, [a]);
    assert.deepEqual(reads, [b, b], "verify the retained target before import and dispatch");
    remote.publishReply = undefined;
    remote.onWrite = async () => {};
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    if (failure === "third read") {
      remote.target = fx.activeMirrorCid;
      assert.equal(await (await restart()).publish(), "unavailable");
    }
    if (conflict) {
      remote.target = b;
      const held = await restart();
      assert.deepEqual(await held.renew(), { outcome: "skipped", reason: "not_published" });
      assert.equal(await held.publish(), "unavailable");
      remote.target = a;
    }
    const retry = await restart();
    assert.equal(retry.wizard.snapshot().ensMirror?.published, null);
    assert.deepEqual(await retry.renew(), { outcome: "skipped", reason: "not_published" });
    await retry.wizard.send("ens-refresh", {});
    await assert.rejects(retry.publish({ confirmPublish: false }), /confirmation_required/);
    await assert.rejects(retry.publish({ expectedRootCid: b }), /receipt_changed/);
    assert.deepEqual(writes, [a]);
    assert.equal(JSON.parse(await journal()).published, null);
    reads.length = 0;
    const target = failure === "lost reply" || conflict ? a : b;
    assert.equal(await retry.publish(), "published");
    assert.deepEqual(reads, [target, target, a]);
    assert.deepEqual(writes, [a, a]);
    assert.equal((await restart()).wizard.snapshot().ensMirror?.published?.ipns, fx.ipnsKey);
  });
}

test("installed Wizard refuses uncertain reads and changes of key, custody, admission, name, app or archive", async t => {
  const { a, b, fx, first, restart, remote, policy, page, writes, journal } = await installedWizard(t);
  const bad = [...uncertainTargets, () => Response.json({}), () => Response.json({ Path: "/ipfs/" + b + "/extra" })];
  for (const reply of bad) {
    remote.resolve = reply;
    assert.equal(await (await restart()).publish(), "unavailable");
    assert.deepEqual(writes, []);
    assert.equal(JSON.parse(await journal()).pendingWrite, undefined);
  }
  remote.resolve = undefined;
  remote.onWrite = async () => { throw new Error("timeout"); };
  assert.equal(await (await restart()).publish(), "unavailable");
  remote.onWrite = async () => {};
  const held = await journal();
  for (const reply of bad) {
    remote.resolve = reply;
    assert.equal(await (await restart()).publish(), "unavailable");
  }
  remote.resolve = undefined;
  remote.keyId = fx.otherIpnsKey;
  assert.equal(await (await restart()).publish(), "unavailable");
  remote.keyId = fx.ipnsKey;
  const config = first.admission.ensConfig;
  for (const changed of [
    { ...first, policy: policy({ ...first.policy.body,
      publisherCustody: { ...first.policy.body.publisherCustody!, generation: 3 } }) },
    await page(a, "reissued"),
    await page(a, "renamed", { ensConfig: { ...config, ens: "other-test.eth" } }),
    await page(a, "other-key", { ensConfig: { ...config, expectedIpns: fx.otherIpnsKey } }),
    await page(a, "different", { receipt: { ...fx.receipt, sourceCommit: "d".repeat(40) } }),
  ]) await assert.rejects((await restart(changed)).publish(), /verify_published_admission/);
  await writeFile(first.admission.carFile, "damaged");
  await assert.rejects((await restart()).publish(), /verify_published_admission/);
  await writeFile(first.admission.carFile, first.car);
  assert.equal(await journal(), held);
  assert.deepEqual(writes, [a]);
  // The site generation may change independently of the signed page and publisher.
  const updated = await restart({ ...first, policy: policy({ ...first.policy.body, generation: 3 }) });
  await assert.rejects(updated.publish({ confirmPublish: false }), /confirmation_required/);
  assert.deepEqual(writes, [a]);
  assert.equal(await updated.publish(), "published");
  assert.deepEqual(writes, [a, a]);
});

test("installed Wizard never grants a legacy reservation a new starting point", async t => {
  const { restart, a, fx, remote, writes, journal, journalPath } = await installedWizard(t);
  await restart();
  const legacy = { ...JSON.parse(await journal()), ens: "community-test.eth",
    pendingWrite: { ipns: fx.ipnsKey, rootCid: a, startedAt: remote.now } };
  await writeFile(journalPath, JSON.stringify(legacy));
  assert.equal(await (await restart()).publish(), "unavailable");
  assert.deepEqual(JSON.parse(await journal()), legacy);
  assert.deepEqual(writes, []);
  remote.target = a;
  assert.equal(await (await restart()).publish(), "published");
  assert.deepEqual(writes, [a]);
});

test("installed Wizard can create a key once but cannot infer absence on retry", async t => {
  const { restart, a, b, fx, remote, writes, journal } = await installedWizard(t, true);
  remote.onWrite = async () => { throw new Error("timeout"); };
  assert.equal(await (await restart()).publish(), "unavailable");
  assert.equal(JSON.parse(await journal()).createdIpns, fx.ipnsKey);
  remote.onWrite = async () => {};
  for (const reply of [...uncertainTargets, () => Response.json({ Path: "/ipfs/" + b })]) {
    remote.resolve = reply;
    const reopened = await restart();
    assert.equal(await reopened.publish(), "unavailable");
    assert.deepEqual(await reopened.renew(), { outcome: "skipped", reason: "not_published" });
    assert.deepEqual(writes, [a]);
  }
  remote.resolve = undefined;
  remote.target = a;
  assert.equal(await (await restart()).publish(), "published");
  assert.deepEqual(writes, [a, a]);
});

test("first reservation rejects ambiguous initial observations even after key creation", async t => {
  const { first, open, publish, remote, writes, journal, fx } = await waitingPage(t, true, "unpublished");
  for (const reply of uncertainTargets) {
    remote.resolve = reply;
    assert.equal((await publish(await open(first), first)).state, "unavailable");
    assert.deepEqual(writes, []);
    assert.equal(JSON.parse(await journal()).pendingWrite, undefined);
    assert.equal(JSON.parse(await journal()).createdIpns, fx.ipnsKey);
  }
});

test("first reservation survives uncertain retries without adopting them as the starting point", async t => {
  const { first, a, b, open, publish, remote, journal, writes } = await firstTimeout(t);
  const reserved = await journal();
  for (const reply of [...uncertainTargets, () => Response.json({ Path: "/ipfs/" + b + "/more" })]) {
    remote.resolve = reply;
    assert.equal((await publish(await open(first), first)).state, "unavailable");
    assert.deepEqual(writes, [a]);
    assert.equal(await journal(), reserved);
  }
  remote.resolve = undefined;
  assert.equal((await publish(await open(first), first)).state, "published", "explicit retry on unchanged B");
  assert.deepEqual(writes, [a, a]);
});

for (const when of ["preflight", "dispatch", "readback"] as const) {
  test(`first reservation remembers a third target at ${when} when the starting CID returns`, async t => {
    const { first, fx, a, b, open, publish, remote, journal, writes } = await firstTimeout(t);
    const reserved = await journal();
    if (when === "preflight") {
      remote.pins.delete(a);
      remote.target = fx.activeMirrorCid;
    } else if (when === "dispatch") {
      remote.onPinCheck = () => { remote.target = fx.activeMirrorCid; };
    } else {
      remote.onWrite = async () => {
        remote.resolve = () => Response.json({ Path: "/ipfs/" + fx.activeMirrorCid });
      };
    }
    assert.equal((await publish(await open(first), first)).state, "unavailable");
    assert.deepEqual(remote.imports, []);
    const held = await journal();
    assert.notEqual(held, reserved, "first conflict was not saved");
    remote.onPinCheck = () => {};
    remote.onWrite = async () => {};
    remote.pins.add(a);
    remote.resolve = undefined;
    remote.target = b;
    assert.equal((await publish(await open(first), first)).state, "unavailable");
    assert.deepEqual(writes, when === "readback" ? [a, a] : [a]);
    assert.equal(await journal(), held);
  });
}

test("first reservation cannot retrofit a starting point onto a legacy timeout", async t => {
  const { first, a, open, publish, remote, writes, journal } = await waitingPage(t, false, "not applied");
  remote.proposal = true;
  const original = await journal();
  assert.equal((await publish(await open(first), first)).state, "unavailable");
  assert.equal(await journal(), original);
  remote.target = a;
  assert.equal((await publish(await open(first), first)).state, "published");
  assert.deepEqual(writes, [a, a]);
});

test("first reservation cannot be used outside the proposal or without an exact saved observation", async t => {
  const { first, fx, a, b, open, publish, remote, writes, journal, journalPath } = await firstTimeout(t);
  const reserved = await journal();
  remote.proposal = false;
  remote.target = a;
  await assert.rejects(publish(await open(first), first), /verify_published_admission|unconfirmed/);
  remote.proposal = true;
  assert.ok(reserved.includes(b));
  await writeFile(journalPath, reserved.replace(b, b + "/extra"));
  await assert.rejects(open(first), /original_changed/);
  await writeFile(journalPath, reserved.replace(b, fx.activeMirrorCid));
  remote.target = fx.activeMirrorCid;
  await assert.rejects(publish(await open(first), first), /verify_published_admission|unconfirmed/);
  assert.deepEqual(writes, [a]);
});

test("first reservation on a reused key cannot rely on an absence assertion", async t => {
  const { first, open, publish, remote, writes, fx } = await waitingPage(t, false, "unpublished");
  remote.target = null;
  remote.absentKey = fx.ipnsKey;
  assert.equal((await publish(await open(first), first)).state, "unavailable");
  assert.deepEqual(writes, []);
});

// Even before a switch has a reservation, the source can change during preflight.
test("a conflicting first switch preflight holds the source when it returns before restart", async t => {
  const { a, fx, first, remote, open, publish, writes, journal } = await waitingPage(t);
  remote.target = fx.activeMirrorCid;
  assert.equal((await publish(await open())).state, "unavailable");
  const held = JSON.parse(await journal());
  assert.equal(held.transition, undefined);
  assert.equal(held.targetConflict, true);
  remote.target = a;
  assert.deepEqual(await (await open()).renewIfDue(), { outcome: "skipped", reason: hold });
  await assert.rejects(publish(await open()), new RegExp(hold));
  assert.deepEqual(writes, [a]);
  assert.equal((await publish(await open(first), first)).state, "published");
  assert.deepEqual(writes, [a, a]);
});

for (const failure of ["lost reply", "lost save"] as const) {
  test(`a switch with a ${failure} cannot revert to the old page after restart`, async (t) => {
    const { a, b, open, publish, writes, remote, journal, fx, first, second, policy } = await waitingPage(t);
    remote.onWrite = async (root) => {
      remote.target = root;
      if (failure === "lost reply") throw new Error("timeout");
      remote.lease = false;
    };
    const setup = await open();
    await assert.rejects(publish(setup), new RegExp(hold));
    remote.lease = true;
    remote.onWrite = async () => {};
    const evidence = await journal();
    assert.ok(evidence.includes(b) && evidence.includes(a) && !evidence.includes(SECRET_TOKEN));
    for (const target of [null, fx.activeMirrorCid, a, b]) {
      remote.target = target;
      const next = await open();
      assert.deepEqual(await next.renewIfDue(), { outcome: "skipped", reason: hold });
      await assert.rejects(publish(await open(first), first), new RegExp(hold));
      if (target !== a && target !== b) await assert.rejects(publish(next), new RegExp(hold));
      assert.equal(await journal(), evidence);
      assert.equal((await next.read(fx.selection)).published?.rootCid, a);
    }
    assert.deepEqual(writes, [a, b]);
    remote.target = failure === "lost reply" ? a : b;
    const retry = await open({ ...second, policy: policy({ ...second.policy.body, generation: 4 }) });
    const refresh = await retry.act("ens-refresh", {}, fx.selection);
    const page = ensPageState(await retry.readAfterAction(null, fx.selection, refresh));
    assert.equal(page?.attention, true);
    assert.match(page?.renewal ?? "", remote.target === a ? /previous page/ : /new page/);
    assert.equal(page?.publishInput?.expectedRootCid, b);
    assert.equal((await retry.act("ens-publish", { ...page?.publishInput }, fx.selection)).state, "published");
    assert.equal((await (await open()).read(fx.selection)).published?.rootCid, b);
    assert.deepEqual(writes, [a, b, b]);
  });
}

test("a verified refresh releases the switch and a late old target needs explicit recovery", async (t) => {
  const { a, b, open, publish, remote, writes, first, fx, journal } = await waitingPage(t);
  const old = await open(first), stale = await open();
  let late!: () => void;
  remote.onWrite = async (root) => {
    late = () => { remote.target = root; };
    throw new Error("timeout");
  };
  assert.equal((await old.renewIfDue()).outcome, "failed");
  remote.onWrite = async () => {};
  await assert.rejects(publish(stale), /unconfirmed|changed/);
  await assert.rejects(publish(await open()), new RegExp(hold));
  const lostAt = remote.now;
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  assert.equal((await (await open()).renewIfDue()).outcome, "renewed");
  assert.deepEqual(writes, [a, a, a]);
  assert.equal((await (await open()).renewIfDue()).outcome, "not_due");
  assert.equal((await publish(await open())).state, "published");
  assert.ok((await journal()).includes(String(lostAt)));
  const setup = await open();
  await setup.act("ens-check", {}, fx.selection);
  const cached = await setup.read(fx.selection);
  assert.ok(ensMirrorIsConnected(cached));
  late();
  assert.equal((await setup.renewIfDue()).outcome, "skipped");
  const view = setup.syncView(cached, fx.selection);
  assert.ok(view && !ensMirrorIsConnected(view));
  assert.match(ensPageState(view)?.renewal ?? "", /previous page/);
  const restarted = await open();
  const page = ensPageState(await restarted.read(fx.selection));
  assert.equal(page?.attention, true);
  assert.equal(page?.publishInput?.expectedRootCid, b);
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  assert.equal((await restarted.renewIfDue()).outcome, "skipped");
  assert.deepEqual(writes, [a, a, a, b]);
  assert.equal((await restarted.act("ens-publish", { ...page?.publishInput }, fx.selection)).state, "published");
  assert.deepEqual(writes, [a, a, a, b, b]);
  assert.equal(remote.target, b);
  assert.ok((await journal()).includes(String(lostAt)));
});

test("a second opener cannot cross an in-flight renewal and a settled write releases its hold", async (t) => {
  const { a, b, open, publish, remote, writes, first } = await waitingPage(t);
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const resume = new Promise<void>((resolve) => { finish = resolve; });
  remote.onWrite = async () => { enter(); await resume; };
  const renewing = (await open(first)).renewIfDue();
  await entered;
  remote.onWrite = async () => {};
  try {
    await assert.rejects(publish(await open()), new RegExp(hold));
  } finally {
    finish();
    await renewing;
  }
  assert.equal((await publish(await open())).state, "published");
  assert.deepEqual(writes, [a, a, b]);
});

test("a retry cannot infer success from B or accept a wrong reply or missing readback", async (t) => {
  const { a, b, fx, open, remote, writes, publish } = await waitingPage(t);
  const original = (await (await open()).read(fx.selection)).published;
  remote.onWrite = async () => { throw new Error("timeout"); };
  await assert.rejects(publish(await open()), new RegExp(hold));
  assert.equal(remote.target, a);
  remote.target = b;
  for (const failure of ["timeout", "response", "readback"]) {
    remote.wrongReply = failure === "response";
    remote.onWrite = async () => {
      if (failure === "timeout") throw new Error("timeout");
      remote.unavailable = failure === "readback";
    };
    const retry = await open();
    await assert.rejects(publish(retry), new RegExp(hold));
    remote.unavailable = false;
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    const next = await open();
    assert.deepEqual((await next.read(fx.selection)).published, original);
    assert.deepEqual(await next.renewIfDue(), { outcome: "skipped", reason: hold });
  }
  remote.onWrite = async () => {};
  assert.equal((await publish(await open())).state, "published");
  assert.deepEqual(writes, [a, b, b, b, b, b]);
});

for (const late of [false, true]) {
  test((late ? "late return" : "uncertain switch") + " needs the same authority, pages, listing and target", async (t) => {
    const { a, b, fx, first, second, page, policy, open, publish, remote, writes } = await waitingPage(t);
    if (late) {
      assert.equal((await publish(await open())).state, "published");
      remote.target = a;
      const setup = await open();
      const cached = await setup.read(fx.selection);
      const result = await setup.act("ens-refresh", {}, fx.selection);
      assert.equal(ensPageState(await setup.readAfterAction(cached, fx.selection, result))?.attention, true);
    } else {
      remote.onWrite = async () => { throw new Error("timeout"); };
      await assert.rejects(publish(await open()), new RegExp(hold));
      remote.onWrite = async () => {};
    }
    const refuse = async (installed = second, retained = first) => {
      const setup = await open(installed, retained);
      await assert.rejects(publish(setup, installed));
      assert.deepEqual(writes, [a, b]);
    };
    await refuse(first);
    await refuse(await page(fx.activeMirrorCid, "third"));
    await refuse(await page(b, "other-admission"));
    await refuse(second, await page(a, "other-source"));
    await refuse(await page(b, "other-name", { ensConfig: { ...second.admission.ensConfig, ens: "other-test.eth" } }));
    const changed = (entry: typeof first) => ({ ...entry, policy: policy({
      ...entry.policy.body, publisherCustody: { ...entry.policy.body.publisherCustody!, generation: 3 },
    }) });
    await refuse(changed(second), changed(first));
    for (const entry of [first, second]) {
      await writeFile(entry.admission.carFile, "broken");
      await refuse();
      await writeFile(entry.admission.carFile, entry.car);
    }
    for (const listed of [[a], [b]]) {
      remote.listed = listed;
      await refuse();
    }
    remote.listed = [a, b];
    remote.keyId = fx.otherIpnsKey;
    await refuse();
    remote.keyId = fx.ipnsKey;
    for (const target of [fx.activeMirrorCid, null, a]) {
      remote.target = target;
      remote.unavailable = target === a;
      await refuse();
      remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
      assert.notEqual((await (await open()).renewIfDue()).outcome, "renewed");
    }
    remote.unavailable = false;
    assert.equal((await publish(await open())).state, "published");
    assert.deepEqual(writes, [a, b, b]);
  });
}

test("after a confirmed switch the next waiting page keeps B renewable and requires B before switching to C", async (t) => {
  const { a, b, fx, open, page, publish, remote, second, writes } = await waitingPage(t);
  const c = fx.activeMirrorCid, third = await page(c, "c");
  assert.equal((await publish(await open())).state, "published");
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  remote.listed = [b, c];
  const changed = await open(third, await page(b, "changed-b"));
  assert.notEqual((await changed.renewIfDue()).outcome, "renewed");
  await assert.rejects(publish(changed, third));
  remote.listed = [b];
  const waiting = await open(third, second);
  assert.equal((await waiting.renewIfDue()).outcome, "renewed");
  assert.equal((await waiting.read(fx.selection)).published?.rootCid, b);
  await assert.rejects(publish(waiting, third), /list_both_pages/);
  assert.deepEqual(writes, [a, b, b]);
  remote.listed = [b, c];
  assert.equal((await publish(await open(third, second), third)).state, "published");
  const reopened = await open(third, second);
  assert.equal((await reopened.read(fx.selection)).published?.rootCid, c);
  assert.equal((await reopened.renewIfDue()).outcome, "not_due");
  assert.deepEqual(writes, [a, b, b, c]);
});

test("a lost C holds B across restart and permits only explicit C for B or C", async (t) => {
  const { a, b, fx, open, page, publish, remote, second, writes } = await waitingPage(t);
  const c = fx.activeMirrorCid, third = await page(c, "c");
  assert.equal((await publish(await open())).state, "published");
  remote.listed = [a, b, c];
  remote.onWrite = async () => { throw new Error("timeout"); };
  await assert.rejects(publish(await open(third, second), third), new RegExp(hold));
  assert.deepEqual(writes, [a, b, c]);
  remote.onWrite = async () => {};
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  for (const target of [b, c, a]) {
    remote.target = target;
    const next = await open(third, second);
    assert.deepEqual(await next.renewIfDue(), { outcome: "skipped", reason: hold });
    assert.equal((await next.read(fx.selection)).published?.rootCid, b);
    await assert.rejects(publish(await open()), new RegExp(hold));
    if (target === a) await assert.rejects(publish(next, third), new RegExp(hold));
    assert.deepEqual(writes, [a, b, c]);
  }
  remote.target = c;
  assert.equal((await publish(await open(third, second), third)).state, "published");
  remote.target = a;
  const late = await open(third, second);
  assert.equal((await late.renewIfDue()).outcome, "skipped");
  await assert.rejects(publish(late, third), new RegExp(hold));
  assert.deepEqual(writes, [a, b, c, c]);
});

test("a late A while C waits stops the switch until the owner confirms B again", async (t) => {
  const { a, b, fx, open, page, publish, remote, second, writes } = await waitingPage(t);
  const c = fx.activeMirrorCid, third = await page(c, "c");
  assert.equal((await publish(await open())).state, "published");
  remote.listed = [a, b, c];
  const waiting = await open(third, second);
  remote.target = a;
  assert.equal((await waiting.renewIfDue()).outcome, "skipped");
  const alert = ensPageState(await waiting.read(fx.selection));
  assert.equal(alert?.attention, true);
  assert.match(alert?.renewal ?? "", /previous page/);
  assert.equal(alert?.publishInput, undefined);
  remote.target = b;
  await assert.rejects(publish(await open(third, second), third), new RegExp(hold));
  assert.deepEqual(writes, [a, b]);
  assert.equal((await publish(await open())).state, "published");
  assert.equal((await publish(await open(third, second), third)).state, "published");
  assert.deepEqual(writes, [a, b, b, c]);
});

for (const stage of ["preflight", "readback"]) {
  test(`a conflicting renewal ${stage} requires confirmation even when B returns before restart`, async (t) => {
    const { a, b, fx, remote, writes, open, publish } = await waitingPage(t);
    const setup = await open();
    assert.equal((await publish(setup)).state, "published");
    await setup.act("ens-check", {}, fx.selection);
    const cached = await setup.read(fx.selection);
    assert.ok(ensMirrorIsConnected(cached));
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    let read = 0;
    remote.resolve = () => ++read === (stage === "preflight" ? 2 : 3)
      ? Response.json({ Path: "/ipfs/" + a }) : undefined;
    assert.equal((await setup.renewIfDue()).outcome, "failed");
    const attempts = stage === "preflight" ? [a, b] : [a, b, b];
    assert.deepEqual(writes, attempts);
    const failed = setup.syncView(cached, fx.selection)!;
    remote.resolve = undefined;
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    const reopened = await open();
    assert.deepEqual(await reopened.renewIfDue(), { outcome: "skipped", reason: hold });
    assert.deepEqual(writes, attempts);
    assert.equal(ensMirrorIsConnected(failed), false);
    assert.equal(ensPageState(failed)?.attention, true);
    const view = await reopened.read(fx.selection);
    assert.deepEqual(view.published, cached.published);
    assert.equal(view.renewal?.consecutiveFailures, 1);
    assert.equal(ensPageState(view)?.publishInput?.expectedRootCid, b);
    await assert.rejects(publish(await open(undefined, null)));
    assert.equal((await publish(reopened)).state, "published");
    assert.deepEqual(writes, [...attempts, b]);
    assert.equal((await (await open()).renewIfDue()).outcome, "not_due");
  });
}

test("the owner can restore a settled B pin after A is retired", async (t) => {
  const { a, b, fx, open, publish, first, second, remote, writes } = await waitingPage(t);
  assert.equal((await publish(await open())).state, "published");
  remote.listed = [b];
  remote.pins.clear();
  await rm(first.admission.carFile);
  await rm(first.admissionFile);
  const setup = await open(second, null);
  for (let attempt = 0; attempt < 3; attempt++) {
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    assert.equal((await setup.renewIfDue()).outcome, "failed");
  }
  assert.deepEqual(remote.imports, []);
  const view = await setup.read(fx.selection);
  assert.equal(view.renewal?.consecutiveFailures, 3);
  const page = ensPageState(view);
  assert.equal(page?.attention, true);
  assert.equal(page?.publishInput?.expectedRootCid, b);
  assert.equal((await setup.act("ens-publish", { ...page?.publishInput }, fx.selection)).state, "published");
  assert.deepEqual(remote.imports, [b]);
  assert.deepEqual(writes, [a, b, b]);
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  assert.equal((await (await open(second, null)).renewIfDue()).outcome, "renewed");
  assert.deepEqual(writes, [a, b, b, b]);
});

test("pin repair requires the current approval, archive, key, site and a fresh matching target", async (t) => {
  const { a, b, fx, open, publish, second, remote, writes, policy } = await waitingPage(t);
  assert.equal((await publish(await open())).state, "published");
  remote.pins.delete(b);
  const refuse = async (installed = second) => {
    const setup = await open(installed, null);
    await assert.rejects(publish(setup));
    assert.deepEqual(remote.imports, []);
    assert.deepEqual(writes, [a, b]);
  };
  const body = second.policy.body;
  await refuse({ ...second, policy: policy({ ...body, publisherCustody: { ...body.publisherCustody!, generation: 3 } }) });
  await writeFile(second.admission.carFile, "changed");
  await refuse();
  await writeFile(second.admission.carFile, second.car);
  remote.listed = [a];
  await refuse();
  remote.listed = [b];
  remote.keyId = fx.otherIpnsKey;
  await refuse();
  remote.keyId = fx.ipnsKey;
  const setup = await open(second, null);
  remote.target = a;
  await assert.rejects(publish(setup));
  remote.target = b;
  await refuse();
});

test("a lost owner confirmation cannot fall back to ordinary pin repair", async (t) => {
  const { a, b, open, publish, remote, writes } = await waitingPage(t);
  assert.equal((await publish(await open())).state, "published");
  remote.onWrite = async () => { throw new Error("timeout"); };
  await assert.rejects(publish(await open()), new RegExp(hold));
  remote.onWrite = async () => {};
  remote.pins.delete(b);
  remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
  const reopened = await open();
  assert.deepEqual(await reopened.renewIfDue(), { outcome: "skipped", reason: hold });
  await assert.rejects(publish(reopened), new RegExp(hold));
  assert.deepEqual(remote.imports, []);
  assert.deepEqual(writes, [a, b, b]);
});

for (const switched of [false, true]) {
  test(`eight days without resolution ${switched ? "after" : "before"} the first switch with a lost refresh`, async (t) => {
    const { a, b, fx, open, first, second, publish, remote, writes, reads } = await waitingPage(t);
    remote.onWrite = async () => { throw new Error("timeout"); };
    assert.equal((await (await open(first)).renewIfDue()).outcome, "failed");
    remote.onWrite = async () => {};
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    assert.equal((await (await open(first)).renewIfDue()).outcome, "renewed");
    if (switched) assert.equal((await publish(await open())).state, "published");
    const current = switched ? second : first;
    const before = (await (await open(current)).read(fx.selection)).published;
    remote.now += 8 * IPNS_REFRESH_INTERVAL_SECONDS;
    for (const [cause, response] of [
      ["timeout", () => { throw new Error("timeout"); }],
      ["ambiguous", () => new Response(null, { status: 500 })],
      ["unresolved", filebaseUnresolved],
      ["simulated expiry", () => Response.json({ Type: "error", Message: "IPNS record expired" }, { status: 404 })],
    ] as const) {
      remote.resolve = response;
      const setup = await open(current);
      const count = reads.length;
      assert.notEqual((await setup.renewIfDue()).outcome, "renewed", cause);
      assert.ok(reads.length > count, cause);
      const view = await setup.read(fx.selection);
      assert.equal(view.publishedStale, true);
      assert.equal(ensPageState(view)?.attention, true);
      assert.deepEqual(view.published, before);
      const result = await publish(setup, current).catch((error) => {
        assert.match(error.message, new RegExp(hold));
        return { state: "unavailable" };
      });
      assert.equal(result.state, "unavailable", cause);
      assert.deepEqual(writes, switched ? [a, a, a, b] : [a, a, a], cause);
      remote.now += 3600;
    }
    remote.resolve = undefined;
    remote.now += IPNS_REFRESH_INTERVAL_SECONDS;
    assert.equal((await (await open(current)).renewIfDue()).outcome, "renewed");
  });
}
