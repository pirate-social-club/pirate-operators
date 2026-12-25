// Failures guarded: lazy non-creation without a coin, missing key silently
// replaced, missing database silently recreated empty, loose permissions or
// mismatched signer key, mainnet allowed or downgraded while live, unsafe coin
// pictures, duplicate palm or wallet bindings, upgrade hold misread, socket
// custody or reconnect failure after service restart, and native binding
// derived from socket presence instead of installed activities (Dance alone).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Address, Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import {
  web2GraphHasCoinActivities,
  web2PolicyHasCoinActivities,
} from "../deploy/linux/community-coin-eligibility.ts";
import {
  fetchCommunityCoinSocket,
  listenCommunityCoin,
  MAX_COIN_BODY_BYTES,
  verifyCommunityCoinSocket,
} from "../deploy/linux/community-coin-socket.ts";
import {
  coinDbPath,
  coinKeyPath,
  coinNetworkDir,
  coinRootPath,
  ensureCoinStorage,
  isUpgradeHeldOnDisk,
  openExistingCoinStorage,
  readCoinNetworkChoice,
  writeCoinNetworkChoice,
} from "../deploy/linux/community-coin-storage.ts";
import { communityCoinSocket } from "../deploy/linux/community-release-path.ts";
import {
  renderFullNativeConfig,
  type NativeGraph,
} from "../deploy/linux/full-native-config.ts";
import { MAIN_CHAIN_ID, TEST_CHAIN_ID } from "../packages/community-coin/network.ts";
import { jpeg } from "./fixtures/community-image.ts";

const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const OTHER_COMMUNITY_ID = ("0x" + "cd".repeat(32)) as Hex;
const WALLET_A = ("0x" + "11".repeat(20)) as Address;
const WALLET_B = ("0x" + "22".repeat(20)) as Address;
const SUBJECT_A = ("0x" + "aa".repeat(32)) as Hex;
const SUBJECT_B = ("0x" + "bb".repeat(32)) as Hex;

async function privateSandbox(t: TestContext, prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("coin storage stays absent without a coin and initializes key and database atomically", async (t) => {
  const wizard = await privateSandbox(t, "coin-storage-");

  assert.equal(await readCoinNetworkChoice(wizard), "test");
  assert.equal(
    await openExistingCoinStorage({
      wizardDirectory: wizard,
      network: "test",
      chainId: TEST_CHAIN_ID,
      communityId: COMMUNITY_ID,
    }),
    null,
  );
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  const created = await ensureCoinStorage({
    wizardDirectory: wizard,
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  });
  const firstSigner = created.signerAddress;
  const keyInfo = await lstat(created.keyPath);
  const dbInfo = await lstat(created.dbPath);
  const dirInfo = await lstat(created.dir);
  assert.equal(dirInfo.mode & 0o777, 0o700);
  assert.equal(keyInfo.mode & 0o777, 0o600);
  assert.equal(dbInfo.mode & 0o777, 0o600);
  assert.equal(created.readMeta().signerAddress, firstSigner);
  assert.equal(created.readMeta().communityId, COMMUNITY_ID);
  assert.equal(created.readMeta().launchedAt, null);
  created.close();

  const reopened = await openExistingCoinStorage({
    wizardDirectory: wizard,
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  });
  assert.ok(reopened);
  assert.equal(reopened.signerAddress, firstSigner);
  reopened.close();
});

test("missing key, missing database, loose permissions, and key mismatch all fail closed", async (t) => {
  const wizard = await privateSandbox(t, "coin-custody-");
  const base = {
    wizardDirectory: wizard,
    network: "test" as const,
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  };
  const created = await ensureCoinStorage(base);
  const originalKey = await readFile(created.keyPath, "latin1");
  const originalDb = await readFile(created.dbPath);
  created.close();

  // Missing key must never be silently regenerated.
  await unlink(coinKeyPath(wizard, "test"));
  await assert.rejects(() => openExistingCoinStorage(base), /coin_key_missing/);
  await assert.rejects(() => ensureCoinStorage(base), /coin_key_missing/);
  await assert.rejects(() => lstat(coinKeyPath(wizard, "test")), { code: "ENOENT" });

  // Loose key permissions refused.
  await writeFile(coinKeyPath(wizard, "test"), originalKey, {
    encoding: "latin1",
    mode: 0o644,
  });
  await chmod(coinKeyPath(wizard, "test"), 0o644);
  await assert.rejects(() => openExistingCoinStorage(base), /coin_key_invalid/);

  // Wrong key refused with coin_key_mismatch.
  await chmod(coinKeyPath(wizard, "test"), 0o600);
  let replacement = generatePrivateKey().toLowerCase();
  while (replacement === originalKey) replacement = generatePrivateKey().toLowerCase();
  await writeFile(coinKeyPath(wizard, "test"), replacement, {
    encoding: "latin1",
    mode: 0o600,
  });
  await assert.rejects(() => openExistingCoinStorage(base), /coin_key_mismatch/);

  // Restore exact key; mismatched community refuses.
  await writeFile(coinKeyPath(wizard, "test"), originalKey, {
    encoding: "latin1",
    mode: 0o600,
  });
  await assert.rejects(
    () => openExistingCoinStorage({ ...base, communityId: OTHER_COMMUNITY_ID }),
    /coin_db_corrupt/,
  );

  // Missing database must never be silently recreated empty.
  await unlink(coinDbPath(wizard, "test"));
  await assert.rejects(() => openExistingCoinStorage(base), /coin_db_missing/);
  await assert.rejects(() => ensureCoinStorage(base), /coin_db_missing/);
  await assert.rejects(() => lstat(coinDbPath(wizard, "test")), { code: "ENOENT" });

  // Corrupt database refused.
  await writeFile(coinDbPath(wizard, "test"), "not-a-sqlite-file", { mode: 0o600 });
  await assert.rejects(() => openExistingCoinStorage(base), /coin_db_corrupt/);

  // Restoring both original files reopens cleanly.
  await writeFile(coinDbPath(wizard, "test"), originalDb, { mode: 0o600 });
  const restored = await openExistingCoinStorage(base);
  assert.ok(restored);
  restored.close();
});

test("mainnet stays refused in code and a live mainnet coin blocks switching to test", async (t) => {
  const wizard = await privateSandbox(t, "coin-network-");
  await assert.rejects(
    () =>
      ensureCoinStorage({
        wizardDirectory: wizard,
        network: "main",
        chainId: MAIN_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    /coin_mainnet_refused/,
  );
  await assert.rejects(
    () => writeCoinNetworkChoice(wizard, "main"),
    /coin_mainnet_refused/,
  );

  // Simulate a restored backup that already has a live coin on main.
  const mainDir = coinNetworkDir(wizard, "main");
  await mkdir(mainDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(coinDbPath(wizard, "main"));
  db.exec(
    "create table attempts (attempt text primary key, data text not null) strict;",
  );
  db.prepare("insert into attempts values (?, ?)").run(
    "0x01",
    JSON.stringify({ state: "live" }),
  );
  db.close();

  await assert.rejects(
    () => writeCoinNetworkChoice(wizard, "test"),
    /coin_network_downgrade_refused/,
  );
  await assert.rejects(
    () =>
      ensureCoinStorage({
        wizardDirectory: wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    /coin_network_downgrade_refused/,
  );
});

test("pictures validate with communityJpeg and palm bindings enforce one-to-one uniqueness", async (t) => {
  const wizard = await privateSandbox(t, "coin-data-");
  const handle = await ensureCoinStorage({
    wizardDirectory: wizard,
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  });
  t.after(() => handle.close());

  const hash = handle.storePicture(jpeg);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(handle.storePicture(`data:image/jpeg;base64,${jpeg}`), hash);
  assert.equal(handle.storePicture(hash), hash);
  assert.equal(handle.storePicture(""), "");

  const stored = handle.readPicture(hash);
  assert.ok(stored);
  assert.equal(createHash("sha256").update(stored).digest("hex"), hash);
  assert.equal(handle.readPicture("0".repeat(64)), null);
  assert.throws(
    () => handle.storePicture("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
    /picture_invalid/,
  );
  assert.throws(() => handle.storePicture("0".repeat(64)), /picture_invalid/);

  handle.saveSkippedInput({ name: "Harbor" });
  assert.deepEqual(handle.readSkippedInput(), { name: "Harbor" });
  handle.clearSkippedInput();
  assert.equal(handle.readSkippedInput(), null);

  assert.deepEqual(
    handle.bindPalm("member-1", WALLET_A, SUBJECT_A, 1_800_000_000),
    { wallet: WALLET_A },
  );
  assert.deepEqual(
    handle.bindPalm("member-1", WALLET_A, SUBJECT_A, 1_800_000_010),
    { wallet: WALLET_A },
  );
  assert.throws(
    () => handle.bindPalm("member-1", WALLET_B, SUBJECT_A, 1_800_000_010),
    /wallet_changed/,
  );
  assert.throws(
    () => handle.bindPalm("member-1", WALLET_A, SUBJECT_B, 1_800_000_010),
    /palm_conflict/,
  );
  assert.throws(
    () => handle.bindPalm("member-2", WALLET_A, SUBJECT_B, 1_800_000_010),
    /wallet_taken/,
  );
  assert.throws(
    () => handle.bindPalm("member-2", WALLET_B, SUBJECT_A, 1_800_000_010),
    /palm_taken/,
  );
});

test("upgrade hold reader matches upgrade-hold phases and fails closed on corrupt journal", async (t) => {
  const configDir = await privateSandbox(t, "coin-hold-");
  const journal = join(configDir, "web2-upgrade-journal.json");

  assert.equal(await isUpgradeHeldOnDisk(configDir), false);
  for (const phase of [
    "starting_predecessor",
    "prepared",
    "staged",
    "stopping",
    "rolling_back",
  ]) {
    await writeFile(journal, JSON.stringify({ phase }));
    assert.equal(await isUpgradeHeldOnDisk(configDir), false, phase);
  }
  for (const phase of ["promoting", "switching", "reconciling", "unknown"]) {
    await writeFile(journal, JSON.stringify({ phase }));
    assert.equal(await isUpgradeHeldOnDisk(configDir), true, phase);
  }
  await writeFile(journal, "{broken json");
  assert.equal(await isUpgradeHeldOnDisk(configDir), true);
});

test("coin socket enforces custody, framing, and clean reconnect after service restart", async (t) => {
  const secretsDir = await privateSandbox(t, "coin-sock-");
  const readbackKey = join(secretsDir, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  let generation = 1;
  const dispatch = async (request: Request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/v1/status") {
      return Response.json({ live: false, generation });
    }
    if (request.method === "GET" && url.pathname === `/v1/picture/${"a".repeat(64)}`) {
      return new Response(Buffer.from(jpeg, "base64"), {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }
    if (request.method === "POST" && url.pathname === "/v1/echo") {
      const body = await request.json();
      return Response.json({ generation, body });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };

  const first = await listenCommunityCoin(readbackKey, dispatch);
  let activeClose: (() => Promise<void>) | undefined = () => first.close();
  t.after(async () => {
    if (activeClose) await activeClose();
  });

  const verified = await verifyCommunityCoinSocket(readbackKey);
  assert.equal(verified, communityCoinSocket(readbackKey));

  const status1 = await fetchCommunityCoinSocket(
    verified,
    new Request("https://coin.internal/v1/status", { method: "GET" }),
  );
  assert.equal(status1.status, 200);
  assert.equal(status1.headers.get("cache-control"), "no-store");
  assert.equal(status1.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await status1.json(), { live: false, generation: 1 });

  const pic = await fetchCommunityCoinSocket(
    verified,
    new Request(`https://coin.internal/v1/picture/${"a".repeat(64)}`, {
      method: "GET",
    }),
  );
  assert.equal(pic.status, 200);
  assert.equal(
    pic.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(pic.headers.get("x-content-type-options"), "nosniff");

  const badMethod = await fetchCommunityCoinSocket(
    verified,
    new Request("https://coin.internal/v1/status", { method: "DELETE" }),
  );
  assert.equal(badMethod.status, 405);

  const badType = await fetchCommunityCoinSocket(
    verified,
    new Request("https://coin.internal/v1/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    }),
  );
  assert.equal(badType.status, 400);

  const tooBig = await fetchCommunityCoinSocket(
    verified,
    new Request("https://coin.internal/v1/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(MAX_COIN_BODY_BYTES + 64) }),
    }),
  );
  assert.equal(tooBig.status, 413);

  // Stop the service: socket path remains on disk refusing connections.
  await first.close();
  activeClose = undefined;
  await assert.rejects(() =>
    fetchCommunityCoinSocket(
      verified,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    ),
  );

  // Start replacement listener on the same path: caller reconnects cleanly.
  generation = 2;
  const second = await listenCommunityCoin(readbackKey, dispatch);
  activeClose = () => second.close();

  const status2 = await fetchCommunityCoinSocket(
    verified,
    new Request("https://coin.internal/v1/status", { method: "GET" }),
  );
  assert.equal(status2.status, 200);
  assert.deepEqual(await status2.json(), { live: false, generation: 2 });
});

test("native coin binding follows installed activities (Dance alone included) and stays reserved", () => {
  const scope = "a".repeat(64);
  const makeGraph = (activities?: Record<string, unknown>): NativeGraph => ({
    installationId: "inst-coin-test",
    durableScope: scope,
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      database: "/var/lib/pirate/db",
      objects: "/var/lib/pirate/objects",
      jobs: "/var/lib/pirate/jobs",
      scheduler: "/var/lib/pirate/scheduler",
      readiness: "/var/lib/pirate/readiness",
    },
    socket: "/run/pirate/startup.sock",
    applicationBindings: activities
      ? [
          {
            name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
            text: JSON.stringify({
              schema: "pirate.community-private-practice/1",
              communityId: COMMUNITY_ID,
              installationId: "inst-coin-test",
              deploymentDigest: "0x" + "1".repeat(64),
              activities,
            }),
          },
        ]
      : [],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope },
    maintenanceConfiguration: { scope },
    directoryRuntimeBinding: "{}",
    allowedOrigins: ["https://carrot.megaeth.com"],
    secretBindings: [],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/run/pirate/tls.key", certificateFile: "/run/pirate/tls.crt" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/opt/pirate/release/probe.json",
    readbackKeyFile: "/run/pirate/secrets/readback.key",
  });

  const noneGraph = makeGraph();
  const danceOnlyGraph = makeGraph({
    study: null,
    karaoke: null,
    dance: { kind: "private-v2", policyHash: "0x" + "2".repeat(64) },
  });
  const studyOnlyGraph = makeGraph({
    study: { kind: "private-v5", profileHash: "0x" + "3".repeat(64) },
    karaoke: null,
    dance: null,
  });
  const rewardsOnlyGraph = makeGraph({
    study: null,
    karaoke: null,
    dance: null,
    rewards: { kind: "web2-song-rewards/1", profileHash: "0x" + "4".repeat(64) },
  });

  assert.equal(web2GraphHasCoinActivities(noneGraph), false);
  assert.equal(web2GraphHasCoinActivities(rewardsOnlyGraph), false);
  assert.equal(web2GraphHasCoinActivities(danceOnlyGraph), true);
  assert.equal(web2GraphHasCoinActivities(studyOnlyGraph), true);

  assert.equal(web2PolicyHasCoinActivities({}), false);
  assert.equal(
    web2PolicyHasCoinActivities({
      privatePractice: { dance: {} as never } as never,
    }),
    true,
  );
  assert.equal(
    web2PolicyHasCoinActivities({
      privatePracticeTemplate: { learning: { study: true, karaoke: false } as never } as never,
    }),
    true,
  );

  const withoutCoin = renderFullNativeConfig(
    noneGraph,
    "serve",
    "1".repeat(64),
    undefined,
    noneGraph.socket,
    true,
    false,
    false,
    false,
    undefined,
    undefined,
    false,
  );
  assert.equal(withoutCoin.includes("COMMUNITY_COIN_SERVICE"), false);
  assert.equal(withoutCoin.includes("community-coin.sock"), false);

  const withCoin = renderFullNativeConfig(
    danceOnlyGraph,
    "serve",
    "1".repeat(64),
    undefined,
    danceOnlyGraph.socket,
    true,
    false,
    false,
    false,
    undefined,
    undefined,
    web2GraphHasCoinActivities(danceOnlyGraph),
  );
  assert.equal(
    withCoin.includes('(name="COMMUNITY_COIN_SERVICE",service="community-coin")'),
    true,
  );
  assert.equal(
    withCoin.includes(
      '(name="community-coin",external=(address="unix:/run/pirate/secrets/community-coin.sock",http=()))',
    ),
    true,
  );

  const forgedApp = makeGraph();
  forgedApp.applicationBindings.push({
    name: "COMMUNITY_COIN_SERVICE",
    service: "deny",
  });
  assert.throws(() =>
    renderFullNativeConfig(forgedApp, "serve", "1".repeat(64)),
  );

  const forgedSecret = makeGraph();
  forgedSecret.secretBindings.push({
    name: "COMMUNITY_COIN_SERVICE",
    path: "/run/pirate/secrets/fake",
  });
  assert.throws(
    () => renderFullNativeConfig(forgedSecret, "serve", "1".repeat(64)),
    /reserved_native_authority_binding/,
  );
});
