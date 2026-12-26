// Part 5 upkeep proofs:
// 1. Daily copy of a site without a coin stays byte-for-byte identical in
//    plaintext stream and report, and older copies without coin files still
//    return cleanly with zero coin files created.
// 2. Daily copy of a site with a live coin captures a consistent snapshot of
//    coin.sqlite together with encrypted signer.hex and network.json, pinning
//    the site's D1 database before coin.sqlite in holdMoment and ignoring
//    interrupted coin temp folders.
// 3. Copy and return both refuse unpaired, mismatched, malformed, or corrupt
//    coin DB/key pairs and refuse main-to-test downgrades while a mainnet coin
//    is live.
// 4. Full copy -> wipe -> return -> boot: returned coin service holds while
//    the chain is silent and reconciles chain payments before counting or
//    paying, never paying twice even when the old server kept delivering after
//    the copy.
// 5. Upgrade host leftovers check accepts a cleanly stopped community-coin.sock
//    and refuses a listening or non-socket path.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openInstalledCommunityCoin } from "../deploy/linux/community-coin-bootstrap.ts";
import { fetchCommunityCoinSocket } from "../deploy/linux/community-coin-socket.ts";
import {
  coinDbPath,
  coinKeyPath,
  coinNetworkDir,
  coinNetworkPath,
  coinRootPath,
} from "../deploy/linux/community-coin-storage.ts";
import {
  CopyRefused,
  writeCommunityCopy,
} from "../deploy/linux/community-copy.ts";
import {
  backupCopyHostStatus,
  backupCopyOverdue,
  LAST_COMPLETE_COPY,
  readBackupCopy,
} from "../deploy/linux/community-copy-status.ts";
import {
  createWeb2CoinUpkeep,
  readCoinDeliveryHold,
} from "../apps/community-wizard/server/web2-coin-upkeep.ts";
import { CommunityError } from "../packages/community/common.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import {
  copyFiles,
  databaseWhole,
  readPublicKey,
  REPORT,
} from "../deploy/linux/community-copy-format.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { placeHostReturn } from "../deploy/linux/web2-host-return.ts";
import { recordRelease } from "./fixtures/returned-community.ts";
import { loadMigrationAndSchemaPlan } from "./fixtures/web2-upgrade-installation.ts";
import {
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { createKey, openCopy } from "../harness/community-copy.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../packages/community/native-business-binding.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import type { Chain, Launched, MayPay, Paid } from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import { networks, type Network } from "../packages/community-coin/network.ts";
import { jpeg } from "./fixtures/community-image.ts";
import { siteAddresses, siteIssuer, siteKeys } from "./fixtures/site-keys.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const run = promisify(execFile);
const E18 = 10n ** 18n;
const SITE = "coin-upkeep-example";
const HOSTNAME = "upkeep.example.test";
const SCOPE = "b".repeat(64);
const OWNER = ("0x" + "50".repeat(20)) as Address;
const MEMBER_1 = ("0x" + "10".repeat(20)) as Address;
const MEMBER_2 = ("0x" + "20".repeat(20)) as Address;
const WALLET_1 = ("0x" + "11".repeat(20)) as Address;
const WALLET_2 = ("0x" + "22".repeat(20)) as Address;
const COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
const REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const SUBJECT_1 = ("0x" + "aa".repeat(32)) as Hex;
const SUBJECT_2 = ("0x" + "bb".repeat(32)) as Hex;
const dayAt = (day: number, offset = 100) => EPOCH + day * DAY + offset;
const sqlString = (value: string) => "'" + value.replaceAll("'", "''") + "'";

const INSTALLATION_FIXTURE = await (async () => {
  const { config, profile, records } = await web2DirectoryFixture(1, "", undefined, {
    chainId: 6343,
    controller: a("4"),
  });
  const profileDoc = web2ProfileDocument(profile);
  const enrollmentId = h("9");
  const txHash = h("8");
  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin: config.app.origin,
    name: config.app.label,
    planId: "b".repeat(64),
    postingPeriod: "60",
    rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"],
    managedOrigin: "https://hosted.example",
    directoryProfile: profileDoc,
    posts: {
      address: config.postsContract,
      runtimeCodeHash: h("4"),
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: config.app.label,
    origin: config.app.origin,
    deployment,
    configuration: config,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId,
      communityId: profileDoc.communityId,
      installationId: profileDoc.installationId,
      profile: profileDoc,
      configurationUri: records[0]!.pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: txHash,
          receipt: null,
        },
      ],
    },
  });
  const pair = generateKeyPairSync("ed25519");
  const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = {
    keyId: "upkeep-fixture-issuer",
    spki: pair.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const body = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId: "web2-" + enrollmentId.slice(2),
    installationId: SITE,
    durableScope: SCOPE,
    generation: 1,
    draft,
    releaseArtifactDigest: h("1"),
    releaseSourceDigest: h("2"),
    targetDigest: "3".repeat(64),
    hostFingerprint: "upkeep-fixture-host",
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const,
      transactionHash: txHash,
      registrationBlock: "51",
      registrationBlockHash: h("7"),
      configurationRevision: 1,
      configurationSha256: "4".repeat(64),
    },
    registrationAuthority: {
      registrar: a("1"),
      registrarRevision: "3",
      maxSafeBlockAgeSeconds: "600",
    },
  };
  const release = {
    schema: "pirate.complete-linux-web2-release/1" as const,
    artifactDigest: body.releaseArtifactDigest,
    sourceDigest: body.releaseSourceDigest,
    graph: {
      installationId: SITE,
      durableScope: SCOPE,
      directoryRuntimeBinding: nativeCanonical(draft.deployment),
    },
  };
  const original = {
    schema: "pirate.web2-native-application-original/1" as const,
    record: signRecord(body, trust, privateKey),
    release: signRecord(release, trust, privateKey),
    trust,
    durableScope: SCOPE,
  };
  const originalJson = nativeCanonical(original);
  const originalDigest = nativeDigest(original);
  await web2NativeOriginal(originalJson);
  return {
    communityKey: profileDoc.communityKey as Hex,
    communityId: profileDoc.communityId.toLowerCase() as Hex,
    sql: [
      "CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY,original_digest TEXT NOT NULL,original_json TEXT NOT NULL)",
      "CREATE TABLE application_identity(id INTEGER PRIMARY KEY)",
      "CREATE TABLE native_business_bindings(kind TEXT)",
      "CREATE TABLE _pirate_linux_migrations(ordinal INTEGER,name TEXT,sha256 TEXT)",
      "CREATE TABLE _pirate_web2_schema(singleton INTEGER PRIMARY KEY,manifest_sha256 TEXT NOT NULL)",
      "CREATE TRIGGER native_original_no_update BEFORE UPDATE ON native_application_original BEGIN SELECT RAISE(ABORT,'native_original_immutable'); END",
      "CREATE TRIGGER native_business_no_update BEFORE UPDATE ON native_business_bindings BEGIN SELECT RAISE(ABORT,'native_business_binding_immutable'); END",
      `INSERT INTO native_application_original VALUES(1,${sqlString(originalDigest)},${sqlString(originalJson)})`,
      `INSERT INTO _pirate_linux_migrations VALUES(1,'0001_setup.sql','${"1".repeat(64)}')`,
      `INSERT INTO _pirate_web2_schema VALUES(1,'${"2".repeat(64)}')`,
    ],
  };
})();
const COMMUNITY_KEY = INSTALLATION_FIXTURE.communityKey;
const COMMUNITY_ID = INSTALLATION_FIXTURE.communityId;
const INSTALLATION_SQL = INSTALLATION_FIXTURE.sql;
assert.equal(directoryInstanceId(6343, COMMUNITY_KEY).toLowerCase(), COMMUNITY_ID);

class PretendChain {
  readonly net: Network = networks.test;
  now = 100n;
  clock = dayAt(0);
  ceiling = 1_000_000;
  used = 0;
  price = 0.00001;
  ownerDollars = 100;
  rpcFails = false;
  onChainPaused = false;
  onChainSigner: Address = ("0x" + "01".repeat(20)) as Address;
  held_ = new Map<string, number>();
  usdm_ = new Map<string, bigint>();
  eth_ = new Map<string, bigint>();
  paid_ = new Map<string, Paid & { block: bigint }>();
  launchedResult: Launched | null = null;
  deliverCount = 0;

  readonly read = {
    getBalance: async ({ address }: { address: Address }) => {
      this.#checkRpc();
      return this.eth_.get(address.toLowerCase()) ?? 10n ** 16n;
    },
    getGasPrice: async () => {
      this.#checkRpc();
      return 1_000_000n;
    },
    readContract: async ({ functionName }: { address: Address; functionName: string }) => {
      this.#checkRpc();
      if (functionName === "paused") return this.onChainPaused;
      if (functionName === "signer") return this.onChainSigner;
      throw new Error(`unexpected readContract ${functionName}`);
    },
    getContractEvents: async () => {
      this.#checkRpc();
      return [];
    },
  };

  #checkRpc() {
    if (this.rpcFails) throw new Error("HTTP request failed: timed out");
  }

  async block() {
    this.#checkRpc();
    return this.now;
  }

  async nextBlock() {
    this.#checkRpc();
    this.now++;
  }

  async time() {
    this.#checkRpc();
    return this.clock;
  }

  async held(token: Address, of: Address) {
    this.#checkRpc();
    if (token.toLowerCase() === this.net.usdm.toLowerCase()) {
      return this.usdm_.get(of.toLowerCase()) ?? 10n * E18;
    }
    return BigInt(this.held_.get(of.toLowerCase()) ?? 0) * E18;
  }

  async worth(_coin: Address, coins: number) {
    this.#checkRpc();
    return coins * this.price;
  }

  async ethWorth(amount: bigint) {
    this.#checkRpc();
    return (Number(amount) / 1e18) * 1500;
  }

  async funds(_payer: Address, dollars: number) {
    this.#checkRpc();
    const missing = Math.max(0, Math.ceil(dollars + 1 - this.ownerDollars));
    return {
      pay: null,
      usdm: (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n,
      eth: 0n,
      has: this.ownerDollars,
      fee: 0.5,
      missing,
      most: Math.max(0, Math.floor(this.ownerDollars - 1)),
    };
  }

  async estimate(dollars: number) {
    this.#checkRpc();
    return dollars * 1_000_000;
  }

  async launch(s: { attempt: Hex; starters?: Address[]; dollars: number }) {
    this.#checkRpc();
    const starter = s.starters?.[0] ?? STARTER_ADDR;
    return {
      starter,
      coins: s.dollars * 1_000_000,
      calls: [{ to: starter, data: "0x1234" as Hex, value: "1000" }],
    };
  }

  async launched(): Promise<Launched | null> {
    this.#checkRpc();
    return this.launchedResult;
  }

  async addMore(_payer: Address, _l: Launched, dollars: number) {
    this.#checkRpc();
    return {
      coins: dollars * 1_000_000,
      calls: [{ to: STARTER_ADDR, data: "0x5678" as Hex, value: "500" }],
    };
  }

  swap(_member: Address, coin: Address, coins: number, leastDollars: number) {
    return [{ to: coin, data: "0xaaaa" as Hex, value: `${coins} ${leastDollars}` }];
  }

  async dailyCeiling() {
    this.#checkRpc();
    return BigInt(this.ceiling) * E18;
  }

  async leftToday() {
    this.#checkRpc();
    return Math.max(0, this.ceiling - this.used);
  }

  async look(_rewards: Address, of: Address, ids: Hex[], blockNumber?: bigint) {
    this.#checkRpc();
    const atBlock = blockNumber ?? this.now;
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map((id) => {
        const p = this.paid_.get(id);
        return p && p.block <= atBlock ? { to: p.to, coins: p.coins } : null;
      }),
    };
  }

  async paid(_rewards: Address, id: Hex, block?: bigint): Promise<Paid | null> {
    this.#checkRpc();
    const p = this.paid_.get(id);
    return p && p.block <= (block ?? this.now) ? { to: p.to, coins: p.coins } : null;
  }

  pay(id: Hex, to: Address, coins: number) {
    const rk = REWARDS_ADDR.toLowerCase();
    const tk = to.toLowerCase();
    const there = this.held_.get(rk) ?? 0;
    if (this.paid_.has(id) || coins > there || this.used + coins > this.ceiling) {
      throw new Error("refused");
    }
    this.held_.set(rk, there - coins);
    this.held_.set(tk, (this.held_.get(tk) ?? 0) + coins);
    this.used += coins;
    this.paid_.set(id, { to: tk as Address, coins, block: ++this.now });
  }

  async deliver(
    _server: unknown,
    _rewards: Address,
    s: Send,
    mayPay: MayPay = () => {},
  ) {
    this.#checkRpc();
    if (this.paid_.has(s.id)) return;
    await mayPay();
    this.deliverCount++;
    await mayPay();
    this.pay(s.id, s.to, s.coins);
  }

  async collect(_server?: unknown, _launched?: unknown, mayPay: MayPay = () => {}) {
    this.#checkRpc();
    await mayPay();
    return false;
  }
}

async function writeFixtureFiles(root: string, files: Record<string, string | Buffer>) {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await writeFile(full, body, { mode: 0o600 });
  }
}

async function makeSiteFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-upkeep-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const keys = join(root, "keys");
  const setup = join(root, "setup");
  for (const dir of [
    state,
    keys,
    setup,
    join(state, "data/db"),
    join(state, "plans"),
    join(state, "wizard"),
    join(state, "inputs"),
    join(state, "service"),
    join(state, "maintenance"),
    join(setup, "public"),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const upstreamCa = "certificate";
  const identities = JSON.stringify({
    schema: "pirate.web2-host-identities/1",
    hostname: HOSTNAME,
    communityKey: COMMUNITY_KEY,
    communityId: COMMUNITY_ID,
    durableScope: SCOPE,
    rewardsProgramId: "0x" + "e".repeat(64),
    addresses: siteAddresses,
    upstreamCaSha256: createHash("sha256").update(upstreamCa).digest("hex"),
  });
  const provision = JSON.stringify({
    dns: { serverIpv4: "192.0.2.1" },
    rpcTransportUrl: "https://rpc.example.test",
  });
  const registered = JSON.stringify({
    schema: "pirate.web2-wizard-original/1",
    revision: 1,
    request: { controller: OWNER },
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
  });
  await writeFixtureFiles(root, {
    ...siteKeys,
    ...siteIssuer(),
    "state/inputs/readback.key": "0".repeat(64),
    "state/inputs/upstream-ca.crt": upstreamCa,
    "state/wizard/web2-wizard-original.json": registered,
    "state/plans/web2-original.json": '{"original":true}',
    "setup/public/identities.json": identities,
    "setup/public/host-0123456789abcdef/provision.json": provision,
  });
  const appDbPath = join(state, "data/db/community.sqlite");
  const appDb = new DatabaseSync(appDbPath);
  try {
    appDb.exec("PRAGMA journal_mode=WAL");
    for (const statement of INSTALLATION_SQL) appDb.exec(statement);
  } finally {
    appDb.close();
  }
  await chmod(appDbPath, 0o600);
  const { privateKey, publicKey } = await createKey(join(root, "copy-key"));
  return {
    root,
    state,
    keys,
    setup,
    wizard: join(state, "wizard"),
    plans: join(state, "plans"),
    readbackKey: join(state, "inputs/readback.key"),
    privateKey,
    publicKey,
  };
}

function createSignedBinding(state: string, plans: string, readbackKey: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "upkeep-test-key",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const policyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "1".repeat(64),
    bootstrapSourceDigest: "0x" + "2".repeat(64),
    installationId: SITE,
    generation: 1,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_900_000_000_000,
    origin: "https://" + HOSTNAME,
    hostFingerprint: "fp-upkeep",
    graph: {
      installationId: SITE,
      durableScope: SCOPE,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        configuration: plans,
        database: join(state, "data/db"),
        objects: join(state, "data/objects"),
        jobs: join(state, "data/jobs"),
        scheduler: join(state, "data/scheduler"),
        readiness: join(state, "data/readiness"),
      },
      socket: join(state, "inputs/startup.sock"),
      applicationBindings: [],
      actors: [],
      requiredRoles: [],
      queueConfiguration: { scope: SCOPE },
      maintenanceConfiguration: { scope: SCOPE },
      allowedOrigins: [],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe.json",
      readbackKeyFile: readbackKey,
    },
    target: {
      schema: "pirate.linux-installed-target/1",
      installationId: SITE,
      stateRoot: state,
      containers: [],
    } as unknown as Web2RuntimeBindingPolicy["target"],
    ingress: {} as Web2RuntimeBindingPolicy["ingress"],
    currentAdmissionFile: join(state, "admission/web2-host-admission.json"),
    bindingDirectory: plans,
    privatePractice: { dance: {} as never } as never,
    nativeRuntimeDirectory: state,
  };
  return {
    policy: signRecord(
      policyBody,
      trust,
      privateKey.export({ format: "der", type: "pkcs8" }),
    ),
    trust,
    lease: { installationId: SITE, assertHeld: async () => {} } as never,
  };
}

async function readDecryptedStream(copyPath: string, privateKeyFile: string) {
  const keyPem = await readFile(privateKeyFile);
  const entries: Array<{ path: string; bytes: Buffer }> = [];
  for await (const file of copyFiles(copyPath, keyPem, () => {})) {
    const parts: Buffer[] = [];
    for await (const chunk of file.content) parts.push(chunk);
    entries.push({ path: file.path, bytes: Buffer.concat(parts) });
  }
  return entries;
}

async function copySite(
  fixture: Awaited<ReturnType<typeof makeSiteFixture>>,
  targetPath: string,
) {
  const recipient = readPublicKey(await readFile(fixture.publicKey));
  return writeCommunityCopy({
    site: SITE,
    publicKey: recipient,
    out: createWriteStream(targetPath),
    state: fixture.state,
    keys: fixture.keys,
    setup: fixture.setup,
    policy: { keys: [], tokens: [] },
    steps: Buffer.from("{}"),
    readSpace: async () => ({ device: 1, free: 2 ** 50 }),
  });
}

async function makeEmptyReturnTarget(root: string, label: string) {
  const target = join(root, label);
  const state = join(target, "state");
  const keys = join(target, "keys");
  const setup = join(target, "setup");
  for (const dir of [
    target,
    state,
    keys,
    setup,
    join(state, "data"),
    join(state, "plans"),
    join(state, "wizard"),
    join(state, "service"),
    join(state, "maintenance"),
    join(setup, "public"),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  return { target, state, keys, setup };
}

async function coinSocketJson(
  socketPath: string,
  path: string,
  body?: unknown,
) {
  const response = await fetchCommunityCoinSocket(
    socketPath,
    new Request(`https://coin.internal${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function launchCoinOnServer(
  fixture: Awaited<ReturnType<typeof makeSiteFixture>>,
  chain: PretendChain,
) {
  const binding = createSignedBinding(fixture.state, fixture.plans, fixture.readbackKey);
  const opened = await openInstalledCommunityCoin(fixture.wizard, binding, {
    communityId: COMMUNITY_ID,
    resolveOwner: () => OWNER,
    clock: () => chain.clock,
    createChain: () => chain as unknown as Chain,
  });
  const kept = await opened.owner.keep({
    draft: {
      name: "Harbor",
      symbol: "HARBOR",
      picture: `data:image/jpeg;base64,${jpeg}`,
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  const prepared = await opened.owner.prepareLaunch({ wish: kept.draft });
  chain.onChainSigner = kept.signerAddress;
  chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
  chain.launchedResult = {
    starter: prepared.starter,
    attempt: prepared.attempt,
    coin: COIN_ADDR,
    rewards: REWARDS_ADDR,
    name: "Harbor",
    symbol: "HARBOR",
    at: dayAt(0),
  };
  const confirmed = await opened.owner.confirmLaunch();
  assert.equal(confirmed.live, true);
  assert(opened.socketPath, "coin socket must be bound once coin is initialized");
  return { opened, signerAddress: kept.signerAddress, pictureHash: kept.draft.picture };
}

test("a copy of a site without a coin stays byte-for-byte identical and an older copy still returns", async (t) => {
  const fixture = await makeSiteFixture(t);
  const copyA = join(fixture.root, "first.copy");
  const copyB = join(fixture.root, "second.copy");

  const resultA = await copySite(fixture, copyA);
  // First complete copy writes state/control/last-complete-copy.json; remove it
  // before the second copy so both runs read an identical filesystem state.
  await rm(join(fixture.state, "control"), { recursive: true, force: true });
  const resultB = await copySite(fixture, copyB);
  assert.deepEqual(resultA.notComplete, []);
  assert.deepEqual(resultA.leftOut, []);
  assert.deepEqual(resultB.notComplete, []);
  assert.deepEqual(resultB.leftOut, []);

  const streamA = await readDecryptedStream(copyA, fixture.privateKey);
  const streamB = await readDecryptedStream(copyB, fixture.privateKey);
  assert.deepEqual(
    streamA.map((e) => e.path),
    streamB.map((e) => e.path),
  );
  for (let i = 0; i < streamA.length; i++) {
    assert.equal(
      streamA[i]!.bytes.equals(streamB[i]!.bytes),
      true,
      `entry ${streamA[i]!.path} must be byte-for-byte identical`,
    );
  }
  assert.equal(
    streamA.some((e) => e.path.includes("community-coin")),
    false,
    "a site without a coin puts no community-coin files into its copy",
  );
  const report = JSON.parse(
    streamA.find((e) => e.path === REPORT)!.bytes.toString("utf8"),
  ) as { notComplete: unknown[]; leftOut: unknown[] };
  assert.deepEqual(report, { notComplete: [], leftOut: [] });

  // Older / coin-free copy still returns cleanly and creates no coin directory.
  const opened = join(fixture.root, "opened-old");
  await openCopy({ copy: copyA, privateKeyFile: fixture.privateKey, folder: opened });
  const fresh = await makeEmptyReturnTarget(fixture.root, "returned-old");
  const placed = await placeCommunityReturn({
    opened,
    copySha256: "a".repeat(64),
    state: fresh.state,
    keys: fresh.keys,
    setup: fresh.setup,
  });
  assert.ok(placed.placed > 0);
  await assert.rejects(lstat(coinRootPath(join(fresh.state, "wizard"))), { code: "ENOENT" });
});

test("daily copy takes a consistent coin.sqlite snapshot together with encrypted signer.hex and network.json, pinning D1 first", async (t) => {
  const fixture = await makeSiteFixture(t);
  const chain = new PretendChain();
  const { opened, pictureHash } = await launchCoinOnServer(fixture, chain);
  t.after(() => opened.close());

  // Record a completion + palm scan, then run live deliveries concurrently while
  // the daily copy snapshots coin.sqlite in WAL mode.
  chain.clock = dayAt(1);
  const earned = await coinSocketJson(opened.socketPath!, "/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "study-day-1",
    at: dayAt(1),
  });
  assert.equal(earned.status, 200);
  assert.equal(
    (await coinSocketJson(opened.socketPath!, "/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: WALLET_1,
      subjectHash: SUBJECT_1,
    })).status,
    200,
  );
  const tmpNoise = join(coinRootPath(fixture.wizard), ".test.9999.deadbeef.tmp");
  await mkdir(tmpNoise, { mode: 0o700 });
  await writeFile(join(tmpNoise, "partial"), "noise", { mode: 0o600 });

  const originalKey = await readFile(coinKeyPath(fixture.wizard, "test"));
  const copyPath = join(fixture.root, "with-coin.copy");
  let delivering = true;
  let concurrentDay = 2;
  let concurrentDeliveries = 0;
  let loopDone = false;
  let loopError: unknown;
  const deliveryLoop = (async () => {
    try {
      while (delivering && concurrentDay <= 200) {
        const day = concurrentDay++;
        chain.clock = dayAt(day);
        const comp = await coinSocketJson(opened.socketPath!, "/v1/completions", {
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: `study-day-${day}`,
          at: dayAt(day),
        });
        assert.equal(comp.status, 200, `concurrent completion day ${day}: ${JSON.stringify(comp.body)}`);
        const del = await coinSocketJson(opened.socketPath!, "/v1/member/deliver", {
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          wallet: WALLET_1,
        });
        assert.equal(del.status, 200, `concurrent delivery day ${day}: ${JSON.stringify(del.body)}`);
        concurrentDeliveries++;
      }
    } catch (error) {
      loopError = error;
    } finally {
      loopDone = true;
    }
  })();
  while (concurrentDeliveries < 1 && !loopDone) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ifError(loopError);
  assert.ok(concurrentDeliveries >= 1, "delivery loop must be running before copy starts");
  const deliveriesBefore = concurrentDeliveries;
  const summary = await copySite(fixture, copyPath);
  const deliveriesDuring = concurrentDeliveries - deliveriesBefore;
  delivering = false;
  await deliveryLoop;
  assert.ifError(loopError);
  assert.ok(deliveriesDuring >= 1, "at least one live delivery must run while the snapshot is made");
  assert.deepEqual(summary.notComplete, []);
  assert.ok(
    summary.leftOut.some(
      (row) =>
        row.path === "state/wizard/community-coin/.test.9999.deadbeef.tmp" &&
        row.reason === "made again",
    ),
    "interrupted coin temp folder must be left out as made again",
  );
  assert.equal(
    summary.leftOut.some((row) => row.reason === "unknown"),
    false,
    `no unknown files expected in leftOut: ${JSON.stringify(summary.leftOut)}`,
  );

  // Encrypted like the other keys: raw ciphertext never exposes signer.hex.
  const rawArchive = await readFile(copyPath);
  assert.equal(rawArchive.includes(originalKey), false, "signer.hex must be encrypted in the copy");

  const entries = await readDecryptedStream(copyPath, fixture.privateKey);
  const paths = entries.map((e) => e.path);
  assert.ok(paths.includes("state/wizard/community-coin/network.json"));
  assert.ok(paths.includes("state/wizard/community-coin/test/signer.hex"));
  assert.ok(paths.includes("state/wizard/community-coin/test/coin.sqlite"));
  assert.equal(
    paths.some((p) => p.endsWith("-wal") || p.endsWith("-shm")),
    false,
    "copied SQLite files must be single self-contained files without WAL sidecars",
  );

  // holdMoment order: site D1 database is pinned and written before coin.sqlite.
  const appDbIndex = paths.indexOf("state/data/db/community.sqlite");
  const coinDbIndex = paths.indexOf("state/wizard/community-coin/test/coin.sqlite");
  assert.ok(appDbIndex >= 0 && coinDbIndex > appDbIndex, "coin.sqlite must follow site D1 database");

  const openedDir = join(fixture.root, "opened-coin");
  await openCopy({ copy: copyPath, privateKeyFile: fixture.privateKey, folder: openedDir });
  const copiedDbPath = join(openedDir, "state/wizard/community-coin/test/coin.sqlite");
  assert.equal(databaseWhole(copiedDbPath), true);
  assert.equal(
    (await readFile(join(openedDir, "state/wizard/community-coin/test/signer.hex"))).equals(originalKey),
    true,
  );
  const copiedDb = new DatabaseSync(copiedDbPath, { readOnly: true });
  try {
    const dayCount = (copiedDb.prepare("SELECT count(*) AS n FROM days WHERE member = ?").get(MEMBER_1) as { n: number }).n;
    const picCount = (copiedDb.prepare("SELECT count(*) AS n FROM pictures WHERE hash = ?").get(pictureHash) as { n: number }).n;
    assert.ok(dayCount >= 1, "WAL-committed completions must be in the snapshotted coin.sqlite");
    assert.equal(picCount, 1, "coin picture must travel inside coin.sqlite");
  } finally {
    copiedDb.close();
  }
});

test("daily copy and return never take or place a coin database without its matching key, and refuse mainnet-to-test downgrade", async (t) => {
  const fixture = await makeSiteFixture(t);
  const chain = new PretendChain();
  const { opened } = await launchCoinOnServer(fixture, chain);
  await opened.close();

  const keyFile = coinKeyPath(fixture.wizard, "test");
  const dbFile = coinDbPath(fixture.wizard, "test");
  const netFile = coinNetworkPath(fixture.wizard);
  const savedKey = await readFile(keyFile);
  const savedDb = await readFile(dbFile);
  const savedNet = await readFile(netFile);

  // 1. Copy refuses coin.sqlite without signer.hex.
  await unlink(keyFile);
  await assert.rejects(
    copySite(fixture, join(fixture.root, "no-key.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_key_missing" &&
      error.detail.path === "state/wizard/community-coin/test/signer.hex",
  );

  // 2. Copy refuses symlinked signer.hex beside coin.sqlite.
  const externalKey = join(fixture.root, "external-signer.hex");
  await writeFile(externalKey, savedKey, { mode: 0o600 });
  await symlink(externalKey, keyFile);
  await assert.rejects(
    copySite(fixture, join(fixture.root, "symlink-key.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_key_missing",
  );
  await unlink(keyFile);

  // 3. Copy refuses wrong key (address mismatch) and malformed key (trailing newline / uppercase).
  const wrongKey = generatePrivateKey().toLowerCase();
  await writeFile(keyFile, wrongKey, { mode: 0o600 });
  await assert.rejects(
    copySite(fixture, join(fixture.root, "wrong-key.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_key_damaged" &&
      error.detail.path === "state/wizard/community-coin/test/signer.hex",
  );
  await writeFile(keyFile, savedKey.toString("latin1") + "\n", { mode: 0o600 });
  await assert.rejects(
    copySite(fixture, join(fixture.root, "newline-key.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_key_damaged",
  );
  await writeFile(keyFile, savedKey.toString("latin1").toUpperCase(), { mode: 0o600 });
  await assert.rejects(
    copySite(fixture, join(fixture.root, "upper-key.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_key_damaged",
  );

  // 4. Copy refuses signer.hex without coin.sqlite.
  await writeFile(keyFile, savedKey, { mode: 0o600 });
  await unlink(dbFile);
  await assert.rejects(
    copySite(fixture, join(fixture.root, "no-db.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_database_missing" &&
      error.detail.path === "state/wizard/community-coin/test/coin.sqlite",
  );

  // 5. Copy refuses corrupt coin.sqlite.
  await writeFile(dbFile, Buffer.from("not-a-sqlite-file"), { mode: 0o600 });
  await assert.rejects(
    copySite(fixture, join(fixture.root, "corrupt-db.copy")),
    (error: unknown) => error instanceof CopyRefused && error.message === "copy_database_damaged",
  );

  // 5b. Copy refuses a coin database whose community_id belongs to another community (even with a matching key).
  await writeFile(dbFile, savedDb, { mode: 0o600 });
  const wrongCommunityId = `0x${"ee".repeat(32)}`;
  {
    const foreignDb = new DatabaseSync(dbFile);
    try {
      foreignDb.prepare("UPDATE meta SET community_id = ? WHERE one = 1").run(wrongCommunityId);
    } finally {
      foreignDb.close();
    }
  }
  await assert.rejects(
    copySite(fixture, join(fixture.root, "foreign-community.copy")),
    (error: unknown) =>
      error instanceof CopyRefused &&
      error.message === "copy_coin_community_mismatch" &&
      error.detail.path === "state/wizard/community-coin/test/coin.sqlite",
  );

  // Restore good test coin and make a clean opened copy for return refusal checks.
  await writeFile(dbFile, savedDb, { mode: 0o600 });
  const goodCopy = join(fixture.root, "good.copy");
  assert.deepEqual((await copySite(fixture, goodCopy)).notComplete, []);

  // 6. Damaged network.json is flagged in notComplete on copy and refused on return.
  await writeFile(netFile, '{"bad":true}', { mode: 0o600 });
  const badNetSummary = await copySite(fixture, join(fixture.root, "bad-net.copy"));
  assert.ok(
    badNetSummary.notComplete.some((row) => row.object === "state/wizard/community-coin/network.json"),
    "damaged network.json must be reported in notComplete",
  );
  await writeFile(netFile, savedNet, { mode: 0o600 });

  // 7. Mainnet live coin with network.json downgraded to "test": flagged on copy and refused on return.
  const mainDir = coinNetworkDir(fixture.wizard, "main");
  await mkdir(mainDir, { mode: 0o700 });
  const mainKey = generatePrivateKey().toLowerCase() as Hex;
  const mainSigner = privateKeyToAccount(mainKey).address.toLowerCase();
  await writeFile(join(mainDir, "signer.hex"), mainKey, { mode: 0o600 });
  const mainDbPath = join(mainDir, "coin.sqlite");
  const mainDb = new DatabaseSync(mainDbPath);
  try {
    mainDb.exec(`
      CREATE TABLE meta (
        one INTEGER PRIMARY KEY CHECK (one = 1),
        schema_version INTEGER NOT NULL,
        network TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        community_id TEXT NOT NULL,
        signer_address TEXT NOT NULL,
        step_skipped INTEGER NOT NULL DEFAULT 0,
        delivery_paused INTEGER NOT NULL DEFAULT 0,
        last_delivery_at INTEGER,
        last_delivery_result TEXT
      ) STRICT;
      CREATE TABLE attempts (attempt TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    `);
    mainDb
      .prepare("INSERT INTO meta(one, schema_version, network, chain_id, community_id, signer_address) VALUES (1, 1, 'main', 4326, ?, ?)")
      .run(COMMUNITY_ID, mainSigner);
    mainDb
      .prepare("INSERT INTO attempts(attempt, data) VALUES ('0x01', ?)")
      .run(JSON.stringify({ state: "live" }));
  } finally {
    mainDb.close();
  }
  await chmod(mainDbPath, 0o600);
  const downgradeCopy = join(fixture.root, "downgrade.copy");
  const downgradeSummary = await copySite(fixture, downgradeCopy);
  assert.ok(
    downgradeSummary.notComplete.some((row) => row.object === "state/wizard/community-coin/network.json"),
    "mainnet live coin with network.json='test' must be flagged in notComplete",
  );
  const openedDowngrade = join(fixture.root, "opened-downgrade");
  await openCopy({ copy: downgradeCopy, privateKeyFile: fixture.privateKey, folder: openedDowngrade });
  const targetDowngrade = await makeEmptyReturnTarget(fixture.root, "target-downgrade");
  await assert.rejects(
    placeCommunityReturn({
      opened: openedDowngrade,
      copySha256: "b".repeat(64),
      state: targetDowngrade.state,
      keys: targetDowngrade.keys,
      setup: targetDowngrade.setup,
    }),
    /community_return_coin_network_downgrade/,
  );
  assert.deepEqual(
    await readdir(join(targetDowngrade.state, "wizard")),
    [],
    "refused return must leave target wizard folder untouched",
  );

  // 8. Return refuses missing key, missing DB, mismatched key, and malformed key before writing.
  for (const [label, mutate, expected] of [
    [
      "missing-key",
      async (dir: string) => unlink(join(dir, "state/wizard/community-coin/test/signer.hex")),
      /community_return_coin_incomplete/,
    ],
    [
      "missing-db",
      async (dir: string) => unlink(join(dir, "state/wizard/community-coin/test/coin.sqlite")),
      /community_return_coin_incomplete/,
    ],
    [
      "mismatched-key",
      async (dir: string) =>
        writeFile(join(dir, "state/wizard/community-coin/test/signer.hex"), generatePrivateKey().toLowerCase(), { mode: 0o600 }),
      /community_return_coin_key_mismatch/,
    ],
    [
      "bad-format-key",
      async (dir: string) =>
        writeFile(join(dir, "state/wizard/community-coin/test/signer.hex"), "not-a-key", { mode: 0o600 }),
      /community_return_coin_key_invalid/,
    ],
    [
      "bad-network-json",
      async (dir: string) =>
        writeFile(join(dir, "state/wizard/community-coin/network.json"), '{"schema":"wrong"}', { mode: 0o600 }),
      /community_return_coin_network_invalid/,
    ],
    [
      "foreign-community-id",
      async (dir: string) => {
        const db = new DatabaseSync(join(dir, "state/wizard/community-coin/test/coin.sqlite"));
        try {
          db.prepare("UPDATE meta SET community_id = ? WHERE one = 1").run(wrongCommunityId);
        } finally {
          db.close();
        }
      },
      /community_return_coin_community_mismatch/,
    ],
  ] as const) {
    const openedMut = join(fixture.root, `opened-${label}`);
    await openCopy({ copy: goodCopy, privateKeyFile: fixture.privateKey, folder: openedMut });
    await mutate(openedMut);
    const fresh = await makeEmptyReturnTarget(fixture.root, `target-${label}`);
    await assert.rejects(
      placeCommunityReturn({
        opened: openedMut,
        copySha256: "c".repeat(64),
        state: fresh.state,
        keys: fresh.keys,
        setup: fresh.setup,
      }),
      expected,
      label,
    );
  }
});

test("full copy -> wipe -> return -> boot: returned service holds offline and asks the chain before counting or paying", async (t) => {
  const fixture = await makeSiteFixture(t);
  const chain = new PretendChain();
  const { opened: oldService, signerAddress } = await launchCoinOnServer(fixture, chain);

  // Day 1: two members earn and scan palms; member 1 receives day 1 delivery before the copy.
  chain.clock = dayAt(1);
  for (const [member, wallet, subject, source] of [
    [MEMBER_1, WALLET_1, SUBJECT_1, "study-m1-d1"],
    [MEMBER_2, WALLET_2, SUBJECT_2, "karaoke-m2-d1"],
  ] as const) {
    assert.equal(
      (await coinSocketJson(oldService.socketPath!, "/v1/completions", {
        communityId: COMMUNITY_ID,
        member,
        activity: "study",
        source,
        at: dayAt(1),
      })).status,
      200,
    );
    assert.equal(
      (await coinSocketJson(oldService.socketPath!, "/v1/member/palm", {
        communityId: COMMUNITY_ID,
        member,
        wallet,
        subjectHash: subject,
      })).status,
      200,
    );
  }
  assert.equal(
    (await coinSocketJson(oldService.socketPath!, "/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: WALLET_1,
    })).status,
    200,
  );
  assert.equal(chain.held_.get(WALLET_1.toLowerCase()), 1000);

  // Day 2: both members earn BEFORE the daily copy.
  chain.clock = dayAt(2);
  for (const [member, source] of [
    [MEMBER_1, "study-m1-d2"],
    [MEMBER_2, "dance-m2-d2"],
  ] as const) {
    assert.equal(
      (await coinSocketJson(oldService.socketPath!, "/v1/completions", {
        communityId: COMMUNITY_ID,
        member,
        activity: "dance",
        source,
        at: dayAt(2),
      })).status,
      200,
    );
  }

  // Pull the real encrypted daily copy while the old server runs.
  const copyPath = join(fixture.root, "return-flow.copy");
  const copied = await copySite(fixture, copyPath);
  assert.deepEqual(copied.notComplete, []);

  // After the copy, the old server keeps running and delivers day 2 to member 1
  // and days 1+2 to member 2 (payments the copy's coin.sqlite does not know!).
  assert.equal(
    (await coinSocketJson(oldService.socketPath!, "/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: WALLET_1,
    })).status,
    200,
  );
  assert.equal(
    (await coinSocketJson(oldService.socketPath!, "/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_2,
      wallet: WALLET_2,
    })).status,
    200,
  );
  const wallet1AfterOld = chain.held_.get(WALLET_1.toLowerCase())!;
  const wallet2AfterOld = chain.held_.get(WALLET_2.toLowerCase())!;
  assert.equal(wallet1AfterOld, 2100); // 1000 + 1100
  assert.equal(wallet2AfterOld, 2100); // 1000 + 1100
  const deliversAfterOld = chain.deliverCount;

  // Wipe old server and advance chain past finality depth before returning onto a fresh server.
  await oldService.close();
  chain.now += 20n;
  await rm(fixture.state, { recursive: true, force: true });

  const openedCopy = join(fixture.root, "opened-return-flow");
  const openedInfo = await openCopy({ copy: copyPath, privateKeyFile: fixture.privateKey, folder: openedCopy });
  // sendReturn's receiving script writes copy-created-at from the verified archive header.
  await writeFile(join(openedCopy, "copy-created-at"), openedInfo.createdAt + "\n", { mode: 0o600 });
  const fresh = await makeEmptyReturnTarget(fixture.root, "fresh-server");
  await placeCommunityReturn({
    opened: openedCopy,
    copySha256: "d".repeat(64),
    state: fresh.state,
    keys: fresh.keys,
    setup: fresh.setup,
  });

  // Verify strict restored permissions on coin folder, key, DB, and network.json.
  const freshWizard = join(fresh.state, "wizard");
  assert.equal((await lstat(coinRootPath(freshWizard))).mode & 0o777, 0o700);
  assert.equal((await lstat(coinNetworkDir(freshWizard, "test"))).mode & 0o777, 0o700);
  assert.equal((await lstat(coinKeyPath(freshWizard, "test"))).mode & 0o777, 0o600);
  assert.equal((await lstat(coinDbPath(freshWizard, "test"))).mode & 0o777, 0o600);
  assert.equal((await lstat(coinNetworkPath(freshWizard))).mode & 0o777, 0o600);

  // The last complete backup copy marker (timestamp + copied live coin signer)
  // survives the return so the restored site does not falsely claim no backup exists.
  const restoredBackup = await readBackupCopy(fresh.state);
  assert.equal(restoredBackup.overdue, false);
  assert.equal(restoredBackup.coinMissing, undefined);
  assert.equal(typeof restoredBackup.at, "number");
  assert.equal(
    Math.abs(restoredBackup.at! - Date.parse(copied.createdAt)) < 1_000,
    true,
    "restored copy marker must keep the returned copy's timestamp",
  );

  // Boot the returned coin service while maintenance-guard.json STILL stands and
  // the chain IS ANSWERING: deliveries must stay held under the return guard even
  // when the chain responds normally.
  chain.rpcFails = false;
  const freshBinding = createSignedBinding(
    fresh.state,
    join(fresh.state, "plans"),
    join(fresh.state, "inputs/readback.key"),
  );
  const returned = await openInstalledCommunityCoin(freshWizard, freshBinding, {
    communityId: COMMUNITY_ID,
    resolveOwner: () => OWNER,
    clock: () => chain.clock,
    createChain: () => chain as unknown as Chain,
  });
  t.after(() => returned.close());
  assert(returned.socketPath, "returned coin service must bind socket on existing coin");

  const holdRoots = {
    configurationRoot: join(fresh.state, "plans"),
    maintenanceRoot: join(fresh.state, "maintenance"),
  };
  assert.equal(await readCoinDeliveryHold(holdRoots), "return");
  const returnedUpkeep = createWeb2CoinUpkeep({ coin: returned.owner, holdRoots });
  await assert.rejects(
    returnedUpkeep.deliverNow(),
    (error: unknown) => error instanceof CommunityError && error.code === "coin_delivery_held",
  );
  assert.equal(
    chain.deliverCount,
    deliversAfterOld,
    "nothing may be paid while the return maintenance guard stands, even when the chain answers",
  );

  // Now simulate an unreachable chain: returned service reports null chain balances
  // and refuses counts and deliveries without paying anything.
  chain.rpcFails = true;

  const offlineView = await coinSocketJson(returned.socketPath, "/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
  });
  assert.equal(offlineView.status, 200);
  assert.equal(offlineView.body.coins, null);
  assert.equal(offlineView.body.ready, null);
  assert.equal("localBalance" in offlineView.body, false);

  chain.clock = dayAt(3);
  const offlineCount = await coinSocketJson(returned.socketPath, "/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "study-m1-d3",
    at: dayAt(3),
  });
  assert.equal(offlineCount.status, 503);

  const offlineDeliver = await coinSocketJson(returned.socketPath, "/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
  });
  assert.equal(offlineDeliver.status, 503);
  assert.equal(chain.deliverCount, deliversAfterOld, "nothing may be paid while chain is silent");

  // Finish the return: remove maintenance-guard.json and write web2-return-hold.json.
  // web2-return-hold.json does NOT hold coin payments once the return guard is gone.
  await writeFile(
    join(fresh.state, "plans", RETURN_HOLD),
    JSON.stringify({
      schema: "pirate.community-return-hold/1",
      copySha256: "d".repeat(64),
      returnId: "1".repeat(64),
    }) + "\n",
    { mode: 0o600 },
  );
  await unlink(join(fresh.state, "maintenance/maintenance-guard.json"));
  assert.equal(await readCoinDeliveryHold(holdRoots), null);

  // Once the return guard is gone and the chain answers, the returned service
  // reconciles automatically before counting or paying and never pays day 2 again.
  chain.rpcFails = false;
  const onlineDeliverNoNewWork = await coinSocketJson(returned.socketPath, "/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    wallet: WALLET_2,
  });
  assert.equal(onlineDeliverNoNewWork.status, 200);
  assert.equal(chain.held_.get(WALLET_2.toLowerCase()), wallet2AfterOld, "member 2 must not be paid twice");
  assert.equal(chain.deliverCount, deliversAfterOld, "no duplicate delivery sent for member 2");

  const day3 = await coinSocketJson(returned.socketPath, "/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "study-m1-d3",
    at: dayAt(3),
  });
  assert.equal(day3.status, 200);
  assert.equal(day3.body.coins, 1200);

  const deliverDay3 = await coinSocketJson(returned.socketPath, "/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
  });
  assert.equal(deliverDay3.status, 200);
  assert.equal(
    chain.held_.get(WALLET_1.toLowerCase()),
    wallet1AfterOld + 1200,
    "only day 3 (1200) is delivered; day 2 was taken over from chain",
  );
  assert.equal(chain.deliverCount, deliversAfterOld + 1);

  const reconciled = await returned.owner.reconcile();
  assert.equal(reconciled.signerAddress, signerAddress);
  assert.equal(reconciled.signerMatchesOnChain, true);
});

test("a live coin makes backup copy immediately due until a complete copy includes its key", async (t) => {
  const fixture = await makeSiteFixture(t);
  const preLaunchCopy = join(fixture.root, "pre-launch.copy");
  assert.deepEqual((await copySite(fixture, preLaunchCopy)).notComplete, []);

  // Before any coin exists, the fresh copy satisfies backupCopy without coinSigners.
  const preStatus = await readBackupCopy(fixture.state);
  assert.equal(preStatus.overdue, false);
  const preRecord = JSON.parse(
    await readFile(join(fixture.state, LAST_COMPLETE_COPY), "utf8"),
  ) as Record<string, unknown>;
  assert.equal("coinSigners" in preRecord, false);

  // As soon as a coin goes live, backupCopy flags coinMissing immediately so its key is copied at once.
  const chain = new PretendChain();
  const { opened, signerAddress } = await launchCoinOnServer(fixture, chain);
  t.after(() => opened.close());
  const launchedStatus = await readBackupCopy(fixture.state);
  assert.equal(launchedStatus.overdue, true);
  assert.equal(launchedStatus.coinMissing, true);
  assert.equal(await backupCopyOverdue(fixture.state), true);
  assert.deepEqual(await backupCopyHostStatus(fixture.state), {
    overdue: true,
    coinMissing: true,
  });

  // Pulling a complete copy that includes the live coin clears overdue and coinMissing.
  const postLaunchCopy = join(fixture.root, "post-launch.copy");
  assert.deepEqual((await copySite(fixture, postLaunchCopy)).notComplete, []);
  const postStatus = await readBackupCopy(fixture.state);
  assert.equal(postStatus.overdue, false);
  assert.equal(postStatus.coinMissing, undefined);
  assert.equal(await backupCopyOverdue(fixture.state), false);
  assert.deepEqual(await backupCopyHostStatus(fixture.state), {
    overdue: false,
    coinMissing: false,
  });
  const postRecord = JSON.parse(
    await readFile(join(fixture.state, LAST_COMPLETE_COPY), "utf8"),
  ) as { coinSigners?: string[] };
  assert.deepEqual(postRecord.coinSigners, [signerAddress.toLowerCase()]);
});

test("placeHostReturn records the testnet coin signer nonce on chain 6343 when present and omits it on older copies", async (t) => {
  const fixture = await makeSiteFixture(t);
  const chain = new PretendChain();
  const { opened, signerAddress } = await launchCoinOnServer(fixture, chain);
  await opened.close();

  const rpcCounts = new Map<string, number>([
    [signerAddress.toLowerCase(), 7],
    [siteAddresses.operator.toLowerCase(), 3],
  ]);
  const rpc = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    let result: unknown = "0x0";
    if (payload.method === "eth_chainId") result = "0x18c7";
    else if (payload.method === "eth_getTransactionCount") {
      const addr = String(payload.params?.[0] ?? "").toLowerCase();
      result = "0x" + (rpcCounts.get(addr) ?? 0).toString(16);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }));
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => rpc.close(() => resolve())));
  const rpcUrl = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;

  await writeFile(
    join(fixture.setup, "public/host-0123456789abcdef/provision.json"),
    JSON.stringify({ dns: { serverIpv4: "192.0.2.1" }, rpcTransportUrl: rpcUrl }),
    { mode: 0o600 },
  );
  const issuerPublic = JSON.parse(
    await readFile(join(fixture.keys, "issuer/issuer-public.json"), "utf8"),
  ) as { trust: TrustAnchor };
  const issuerKey = await readFile(join(fixture.keys, "issuer/issuer-ed25519.pkcs8.der"));
  await mkdir(join(fixture.state, "service/service-secrets"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(fixture.state, "service/service-secrets/backend.json"),
    JSON.stringify({ bindingPolicy: signRecord({}, issuerPublic.trust, issuerKey) }),
    { mode: 0o600 },
  );
  const migrationPlan = await loadMigrationAndSchemaPlan("f".repeat(64), { privateDance: true });
  const appDb = new DatabaseSync(join(fixture.state, "data/db/community.sqlite"));
  try {
    appDb.exec("DROP TABLE _pirate_linux_migrations; DROP TABLE _pirate_web2_schema;");
    await recordRelease(appDb, migrationPlan);
  } finally {
    appDb.close();
  }
  const migrationPlanFile = join(fixture.root, "migration-plan.json");
  await writeFile(migrationPlanFile, JSON.stringify(migrationPlan), { mode: 0o600 });

  // Copy WITH coin: placeHostReturn records accounts.coin with its chain nonce.
  const copyWithCoin = join(fixture.root, "host-return-coin.copy");
  assert.deepEqual((await copySite(fixture, copyWithCoin)).notComplete, []);
  const openedWithCoin = join(fixture.root, "opened-host-return-coin");
  await openCopy({ copy: copyWithCoin, privateKeyFile: fixture.privateKey, folder: openedWithCoin });
  const digestA = "e".repeat(64);
  await writeFile(join(openedWithCoin, "copy-sha256"), digestA + "\n", { mode: 0o600 });
  const targetA = await makeEmptyReturnTarget(fixture.root, "host-return-target-a");
  const placedWithCoin = await placeHostReturn(
    {
      opened: openedWithCoin,
      copySha256: digestA,
      state: targetA.state,
      keys: targetA.keys,
      setup: targetA.setup,
      hostname: HOSTNAME,
      serverIpv4: "127.0.0.9",
      oldServer: "192.0.2.1",
      migrationPlan: migrationPlanFile,
    },
    { addresses: async () => [] },
  );
  assert("accounts" in placedWithCoin);
  assert.deepEqual(placedWithCoin.accounts.coin, { address: signerAddress, transactions: 7 });

  // Older copy WITHOUT coin: accounts.coin is absent.
  await rm(coinRootPath(fixture.wizard), { recursive: true, force: true });
  const copyNoCoin = join(fixture.root, "host-return-nocoin.copy");
  assert.deepEqual((await copySite(fixture, copyNoCoin)).notComplete, []);
  const openedNoCoin = join(fixture.root, "opened-host-return-nocoin");
  await openCopy({ copy: copyNoCoin, privateKeyFile: fixture.privateKey, folder: openedNoCoin });
  const digestB = "f".repeat(64);
  await writeFile(join(openedNoCoin, "copy-sha256"), digestB + "\n", { mode: 0o600 });
  const targetB = await makeEmptyReturnTarget(fixture.root, "host-return-target-b");
  const placedNoCoin = await placeHostReturn(
    {
      opened: openedNoCoin,
      copySha256: digestB,
      state: targetB.state,
      keys: targetB.keys,
      setup: targetB.setup,
      hostname: HOSTNAME,
      serverIpv4: "127.0.0.9",
      oldServer: "192.0.2.1",
      migrationPlan: migrationPlanFile,
    },
    { addresses: async () => [] },
  );
  assert("accounts" in placedNoCoin);
  assert.equal("coin" in placedNoCoin.accounts, false);
});

test("upgrade host leftovers accepts a dead community-coin.sock and refuses a listening one", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "coin-upgrade-leftovers-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const upgradeHostDir = join(import.meta.dirname, "../deploy/linux/web2-upgrade-host");

  const script = `
import json, socket, sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import account as account_mod
import host as host_mod

base = Path(sys.argv[2])
sock_dir = base / "inputs"
ctrl_dir = base / "control"
sock_dir.mkdir(mode=0o700)
ctrl_dir.mkdir(mode=0o700)

class TestHost(host_mod.Host):
    def __init__(self):
        self.facts = {"socketDirectory": str(sock_dir), "controlDirectory": str(ctrl_dir), "ports": []}
    def as_service(self, args):
        return account_mod.files([str(a) for a in args]).decode()

host_mod.port_free = lambda _port: True
h = TestHost()
# 1. Absent coin socket -> clean.
absent_result = h.leftovers()

# 2. Live listening coin socket -> reported as leftover.
coin_sock = sock_dir / "community-coin.sock"
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(str(coin_sock))
srv.listen(4)
live_result = h.leftovers()

# 3. Cleanly stopped (dead) coin socket -> accepted as not a leftover and never deleted.
srv.close()
dead_result = h.leftovers()
still_exists = coin_sock.exists()

# 4. Plain file in place of coin socket -> reported as leftover.
coin_sock.unlink()
coin_sock.write_text("not a socket")
file_result = h.leftovers()

print(json.dumps({
    "absent": absent_result,
    "live": live_result,
    "dead": dead_result,
    "stillExists": still_exists,
    "file": file_result,
}))
`;
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", script, upgradeHostDir, dir]);
  const result = JSON.parse(stdout) as {
    absent: string[];
    live: string[];
    dead: string[];
    stillExists: boolean;
    file: string[];
  };
  assert.deepEqual(result.absent, []);
  assert.deepEqual(result.live, ["community-coin.sock"]);
  assert.deepEqual(result.dead, []);
  assert.equal(result.stillExists, true);
  assert.deepEqual(result.file, ["community-coin.sock"]);
});
