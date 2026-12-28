// Full real-daemon end-to-end journey for post-v1 multi-TLD `<username>.<tld>` member names.
// Runs ONLY real programs on local ephemeral ports and an isolated Docker bridge (zero mocks for
// Caddy, PowerDNS, Handshake hsd, EVM, or community migrations/profiles):
//  - Real pinned Caddy v2.11.9 (`tls { get_certificate http ... }` + `reverse_proxy`)
//  - Real PowerDNS Authoritative 5.1 (`powerdns/pdns-auth-51:latest`, ECDSAP256SHA256 + NSEC3)
//  - Real Handshake `hsd` 8.0.0 regtest (wallet, RPC `getnameinfo`+`gettxout`, DNSSEC recursive resolver)
//  - Real Anvil + pinned `SharedNameRegistryV5`
//  - Real community D1 migrations + `communityProfilesApi` + `pirateNamesCommunityProxyApi`
//  - Real `startPirateNameClaimServer` (SQLite `DELETE` mode + persistent `pirate_v4_tlds`)
//  - Real permanent `MultiTldZoneSyncRunner.startInterval(...)` started with ONLY the 1st TLD
//  - Real `startPirateProfileHost({ mode: "caddy-loopback", certPort, certSecret, claimsDbPath, ... })`
//
// Proves:
//  1. Live admission of `testtld` verified against real `hsd` (`{ version, hash, string }` owner address,
//     GLUE4/NS, DS) and real PowerDNS 5.1 DNSSEC RRSIGs with V5 730-day authority lifetime.
//  2. One-emoji names (`🌊`, `xn--qg8h`) are refused (422) BEFORE anything is signed (`grantSignCount === 0`).
//  3. Member claims `sailor01.testtld` through SIWE -> proxy (`author_id` in Ed25519 JWT) -> claim server -> V5.
//  4. Running DNS updater publishes `sailor01.testtld` A + `_443._tcp.sailor01.testtld` TLSA to PowerDNS 5.1.
//  5. Real `hsd` DNSSEC-validating recursive resolver validates `sailor01.testtld` A & TLSA (`AD=true`).
//  6. Opening `https://sailor01.testtld/` through real pinned Caddy v2.11.9 using the DNS answers verifies
//     exact-name cert SAN, exact SPKI match to the DNS TLSA 3 1 1 record, cookie-free 200 HTML, and real
//     profile content from `/api/public/authors/<author>/activity`.
//  7. Adding a 2nd TLD (`secondtld`) and a 3rd EMOJI TLD (`xn--qg8h`, 🌊) WHILE EVERYTHING RUNS (zero restarts
//     of updater, profile host, or Caddy) automatically discovers both TLDs from `pirate_v4_tlds`, claims an
//     8-emoji name (`🌊🔥❤️🇳🇱👍🏽1️⃣🎧🌙` -> `xn--1-2sn360a5p05cja68nfd94cbwhy35e.xn--qg8h`), syncs both into
//     PowerDNS 5.1, validates via real `hsd` (`AD=true`), and opens through real Caddy with exact-name cert
//     + identical TLSA pin.
//  8. Real Handshake `sendupdate` on `testtld` changes the owner UTXO outpoint while preserving the bech32
//     owner address so `observeHsdTldHolder` + `planTldRefresh` keep continuity (never false `holder_changed`).
//  9. Transferring `sailor01.testtld` ERC-721 removes BOTH A and `_443._tcp` TLSA in real PowerDNS 5.1
//     (`NXDOMAIN` with `AD=true` in real `hsd`) and turns the page through real Caddy into a plain page.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  createWalletClient,
  defineChain,
  http,
  keccak256,
  stringToHex,
  type Account,
  type Hex,
  type TransactionSerializedEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DNS_TYPE_CODES, HsdRpcClient, queryDnsUdp, type ParsedTlsa } from "../packages/community-names/hns-regtest-dns.ts";
import {
  PowerDnsClient,
  probeAuthoritativeZoneHealth,
} from "../packages/community-names/pirate-zone-publisher.ts";
import { generateProfileHostKeyPair, mintExactNameCertificate } from "../packages/community-names/profile-host-certs.ts";
import {
  executePlannedRegistryActions,
  observeHsdTldHolder,
  planTldOpenV5,
  planTldRefreshV5,
  type PlannedRegistryAction,
  type PrepareNewTldZoneResult,
} from "../packages/community-names/tld-admission.ts";
import type { NamespaceAttestationV5, V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { AttestationActionV5, sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { communityProfilesApi } from "../services/community-profiles.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import { startPirateNameClaimServer } from "../services/pirate-name-claim-server.ts";
import type { PirateClaimView } from "../services/pirate-name-claim-service.ts";
import {
  createCommunityApiProfileHostLookup,
  createV4ProfileChainPort,
  startPirateProfileHost,
} from "../services/pirate-profile-host.ts";
import {
  derivePerTldStateFilePath,
  MultiTldZoneSyncRunner,
  parseMultiZoneSyncConfig,
} from "../services/pirate-zone-sync-runner.ts";
import { communityRuntime } from "../test/community-runtime.ts";
import { findFreeTcpPort, startLocalV4Stack } from "./hns-v4-local-stack.ts";
import { verifyLoginOffline } from "./login-verifier.ts";

const ADMISSION_CLI_SCRIPT = fileURLToPath(new URL("./hns-tld-admission-cli.ts", import.meta.url));

const PDNS_IMAGE = process.env.PIRATE_PDNS_IMAGE ?? "powerdns/pdns-auth-51:latest";
const HSD_CONTAINER_IMAGE = process.env.PIRATE_HSD_CONTAINER_IMAGE ?? "ubuntu:24.04";
const CADDY_BIN = process.env.PIRATE_CADDY_BIN ?? "/home/t42/.cache/pirate-caddy-2.11.9/caddy";
const HSD_NODE_MODULES =
  process.env.PIRATE_HSD_NODE_MODULES ??
  "/media/t42/codedrive/Code/pirate-workspace/experiments/pirate-registry/node_modules";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

function createIsolatedBridge(name: string): { subnetPrefix: string } {
  for (let attempt = 0; attempt < 24; attempt++) {
    const octet = 140 + ((randomBytes(1)[0]! + attempt) % 100);
    const prefix = `10.252.${octet}`;
    try {
      docker(["network", "create", `--subnet=${prefix}.0/24`, name]);
      return { subnetPrefix: prefix };
    } catch {}
  }
  throw new Error(`unable to allocate isolated Docker bridge network ${name}`);
}

async function waitForReady(check: () => Promise<boolean>, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function mappedHostPort(container: string, containerPort: string): number {
  const out = docker(["port", container, containerPort]);
  const port = Number(out.split("\n")[0]!.split(":").pop());
  assert.ok(Number.isInteger(port) && port > 0, `invalid port mapping for ${container} ${containerPort}: ${out}`);
  return port;
}

async function startPowerDnsContainer(opts: {
  name: string;
  network: string;
  ip: string;
  hostDnsPort: number;
  dataDir: string;
  apiKey: string;
}): Promise<{ apiPort: number; dnsPort: number; client: PowerDnsClient }> {
  mkdirSync(opts.dataDir, { recursive: true });
  chmodSync(opts.dataDir, 0o777);
  docker([
    "run",
    "--rm",
    "-v",
    `${opts.dataDir}:/var/lib/powerdns`,
    "--entrypoint",
    "sh",
    PDNS_IMAGE,
    "-c",
    "sqlite3 /var/lib/powerdns/pdns.sqlite3 < /usr/local/share/doc/pdns/schema.sqlite3.sql && chmod 666 /var/lib/powerdns/pdns.sqlite3",
  ]);
  docker([
    "run",
    "-d",
    "--user",
    "0",
    "--name",
    opts.name,
    "--network",
    opts.network,
    "--ip",
    opts.ip,
    "-p",
    "127.0.0.1:0:8081",
    "-p",
    `127.0.0.1:${opts.hostDnsPort}:5353/udp`,
    "-p",
    `127.0.0.1:${opts.hostDnsPort}:5353/tcp`,
    "-v",
    `${opts.dataDir}:/var/lib/powerdns`,
    "--entrypoint",
    "pdns_server",
    PDNS_IMAGE,
    "--launch=gsqlite3",
    "--gsqlite3-database=/var/lib/powerdns/pdns.sqlite3",
    "--gsqlite3-dnssec=yes",
    "--direct-dnskey=yes",
    "--api=yes",
    `--api-key=${opts.apiKey}`,
    "--webserver=yes",
    "--webserver-address=0.0.0.0",
    "--webserver-port=8081",
    "--webserver-allow-from=0.0.0.0/0",
    "--local-address=0.0.0.0:53,0.0.0.0:5353",
    "--daemon=no",
    "--guardian=no",
  ]);
  const apiPort = mappedHostPort(opts.name, "8081/tcp");
  const client = new PowerDnsClient({ apiBaseUrl: `http://127.0.0.1:${apiPort}`, apiKey: opts.apiKey });
  await waitForReady(async () => (await client.request("")).status === 200, `${opts.name} PowerDNS API`);
  return { apiPort, dnsPort: opts.hostDnsPort, client };
}

async function registerHsdTld(hsd: HsdRpcClient, addr: string, tld: string, records: unknown[]): Promise<void> {
  await hsd.wallet("sendopen", [tld]);
  await hsd.node("generatetoaddress", [6, addr]);
  await hsd.wallet("sendbid", [tld, 1, 2]);
  await hsd.node("generatetoaddress", [5, addr]);
  await hsd.wallet("sendreveal", [tld]);
  await hsd.node("generatetoaddress", [10, addr]);
  await hsd.wallet("sendupdate", [tld, { records }]);
  await hsd.node("generatetoaddress", [15, addr]);
}

async function openHttpsViaCaddyAndVerifyDane(opts: {
  connectHost: string;
  connectPort: number;
  hostname: string;
  expectedTlsaString: string;
}): Promise<{ statusLine: string; headersRaw: string; body: string; peerSan: string; peerSpkiSha256: string; tlsProtocol: string }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: opts.connectHost,
        port: opts.connectPort,
        servername: opts.hostname,
        rejectUnauthorized: false,
        ALPNProtocols: ["http/1.1"],
      },
      () => {
        try {
          const peer = socket.getPeerCertificate(true);
          if (!peer || !peer.raw) throw new Error("missing_peer_certificate");
          const x509 = new X509Certificate(peer.raw);
          const matched = x509.checkHost(opts.hostname, { wildcards: false, subject: "never" });
          if (matched !== opts.hostname) {
            throw new Error(`exact_name_cert_mismatch: expected ${opts.hostname}, san=${x509.subjectAltName}`);
          }
          const spkiDer = x509.publicKey.export({ format: "der", type: "spki" });
          const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
          const expectedParts = opts.expectedTlsaString.trim().toLowerCase().split(/\s+/);
          if (
            expectedParts.length !== 4 ||
            expectedParts[0] !== "3" ||
            expectedParts[1] !== "1" ||
            expectedParts[2] !== "1" ||
            expectedParts[3] !== spkiSha256
          ) {
            throw new Error(`dane_tlsa_mismatch: dns=${opts.expectedTlsaString}, cert_spki=${spkiSha256}`);
          }
          const tlsProtocol = socket.getProtocol() ?? "";
          let raw = "";
          socket.on("data", (chunk) => {
            raw += chunk.toString("utf8");
          });
          socket.on("end", () => {
            const sep = raw.indexOf("\r\n\r\n");
            const head = sep >= 0 ? raw.slice(0, sep) : raw;
            const body = sep >= 0 ? raw.slice(sep + 4) : "";
            const statusLine = head.split("\r\n")[0] ?? "";
            resolve({
              statusLine,
              headersRaw: head,
              body,
              peerSan: x509.subjectAltName ?? "",
              peerSpkiSha256: spkiSha256,
              tlsProtocol,
            });
          });
          socket.write(`GET / HTTP/1.1\r\nHost: ${opts.hostname}\r\nConnection: close\r\n\r\n`);
        } catch (err) {
          socket.destroy();
          reject(err);
        }
      },
    );
    socket.setTimeout(8_000, () => {
      socket.destroy();
      reject(new Error(`tls_timeout for ${opts.hostname}`));
    });
    socket.on("error", reject);
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  assert.ok(existsSync(CADDY_BIN), `pinned Caddy binary not found at ${CADDY_BIN}`);
  assert.ok(existsSync(join(HSD_NODE_MODULES, "hsd/bin/hsd")), `hsd not found under ${HSD_NODE_MODULES}`);

  const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(tmpBase, { recursive: true });
  const runId = randomBytes(4).toString("hex");
  const scratchDir = mkdtempSync(join(tmpBase, `pirate-live-journey-${runId}-`));
  const claimsDbPath = join(scratchDir, "claims.sqlite");
  const netName = `pirate-live-j-${runId}`;
  const pdnsName = `pirate-live-pdns-${runId}`;
  const hsdName = `pirate-live-hsd-${runId}`;

  const stack = await startLocalV4Stack();
  const runtime = await communityRuntime({ profiles: true });
  let caddyProc: ChildProcess | undefined;
  let siteServer: HttpsServer | undefined;
  let claimServer: Awaited<ReturnType<typeof startPirateNameClaimServer>> | undefined;
  let profileHost: Awaited<ReturnType<typeof startPirateProfileHost>> | undefined;
  let zoneLoop: { stop: () => Promise<void> } | undefined;
  let bridgeCreated = false;

  try {
    // 1. Start real PowerDNS 5.1 container on isolated Docker bridge.
    const [pdnsHostDnsPort, caddyPort, certPort, profilePort, sitePort] = await Promise.all([
      findFreeTcpPort(),
      findFreeTcpPort(),
      findFreeTcpPort(),
      findFreeTcpPort(),
      findFreeTcpPort(),
    ]);
    const { subnetPrefix } = createIsolatedBridge(netName);
    bridgeCreated = true;
    const pdnsIp = `${subnetPrefix}.10`;
    const hsdIp = `${subnetPrefix}.20`;
    const pdnsApiKey = `pdns-${runId}`;
    const pdns = await startPowerDnsContainer({
      name: pdnsName,
      network: netName,
      ip: pdnsIp,
      hostDnsPort: pdnsHostDnsPort,
      dataDir: join(scratchDir, "pdns"),
      apiKey: pdnsApiKey,
    });

    // 2. Start real Handshake `hsd` 8.0.0 regtest daemon on the SAME Docker bridge as PowerDNS 5.1
    //    so hsd's recursive DNSSEC resolver queries PowerDNS on `pdnsIp:53` directly inside the bridge.
    const hsdApiKey = `hsd-${runId}`;
    const hostNodeBin = realpathSync(process.execPath);
    docker([
      "run",
      "-d",
      "--name",
      hsdName,
      "--network",
      netName,
      "--ip",
      hsdIp,
      "-p",
      "127.0.0.1:0:14037",
      "-p",
      "127.0.0.1:0:14039",
      "-p",
      "127.0.0.1:0:5350/udp",
      "-v",
      `${hostNodeBin}:/usr/local/bin/node:ro`,
      "-v",
      `${HSD_NODE_MODULES}:/opt/node_modules:ro`,
      HSD_CONTAINER_IMAGE,
      "/usr/local/bin/node",
      "/opt/node_modules/hsd/bin/hsd",
      "--network=regtest",
      "--memory=true",
      "--http-host=0.0.0.0",
      "--wallet-http-host=0.0.0.0",
      "--rs-host=0.0.0.0",
      "--rs-port=5350",
      "--ns-host=0.0.0.0",
      "--ns-port=5349",
      `--api-key=${hsdApiKey}`,
      "--log-level=warning",
    ]);
    const hsdRpcPort = mappedHostPort(hsdName, "14037/tcp");
    const hsdWalletPort = mappedHostPort(hsdName, "14039/tcp");
    const hsdRsPort = mappedHostPort(hsdName, "5350/udp");

    const hsd = new HsdRpcClient({
      nodeUrl: `http://127.0.0.1:${hsdRpcPort}/`,
      walletUrl: `http://127.0.0.1:${hsdWalletPort}/`,
      apiKey: hsdApiKey,
      expectedNetwork: "regtest",
      providerName: `hsd_regtest:${hsdRpcPort}`,
    });
    await waitForReady(async () => (await hsd.node<number>("getblockcount")) >= 0, "real hsd regtest RPC");
    const miningAddr = await hsd.wallet<string>("getnewaddress");
    await hsd.node("generatetoaddress", [120, miningAddr]);

    // 3. Community identity, real SIWE member account, and real community public author API server.
    const issuer = generateKeyPairSync("ed25519");
    const issuerPubPem = issuer.publicKey.export({ type: "spki", format: "pem" }).toString();
    const issuerPrivPem = issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const audience = "pirate-name-claim-service:live-journey";
    const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
    const member1Wallet = privateKeyToAccount(`0x${"55".repeat(32)}`);
    const member2Wallet = privateKeyToAccount(`0x${"66".repeat(32)}`);
    const deployment = JSON.parse(
      readFileSync(
        new URL("../docs/deployments/first-song-managed-20261105.configuration.json", import.meta.url),
        "utf8",
      ),
    );
    const communityConfig = validateConfig({
      ...deployment.configuration,
      publisher: publisher.address.toLowerCase(),
    });
    const communityId = communityConfig.communityId;
    const communityOrigin = "https://club.testtld";
    const authCtx = { communityId, origin: communityOrigin };

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const walletFor = (account: Account) =>
      createWalletClient({ chain: localChain, account, transport: http(stack.rpcUrl) });
    // Fund member1Wallet so it can send ERC-721 transferFrom later.
    const fundHash = await walletFor(stack.accounts.admin).sendTransaction({
      to: member1Wallet.address,
      value: 1_000_000_000_000_000_000n,
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: fundHash });
    await stack.settle();

    // Sign in Member 1 via real SIWE and save a real profile via `communityProfilesApi`.
    const ch = await loginChallenge(runtime.db, authCtx, member1Wallet.address);
    const sig = await member1Wallet.signMessage({ message: ch.message });
    const ver = await loginVerify(runtime.db, authCtx, ch.id, sig, verifyLoginOffline);
    const cookie = ver.cookie.split(";")[0]!;
    const session1 = await accountSession(new Request(communityOrigin, { headers: { cookie } }), runtime.db, authCtx);

    const samplePostId = `0x${"aa".repeat(32)}`;
    const sampleTxHash = `0x${"bb".repeat(32)}`;
    const profileApiPorts = {
      db: runtime.db,
      context: authCtx,
      publicPosts: async (
        authorId: string,
        page: (songs: readonly { postId: string; transactionHash: string }[]) => Promise<readonly string[]>,
      ) => {
        if (authorId !== session1.author_id) {
          await page([]);
          return { communityId, posts: [] };
        }
        await page([{ postId: samplePostId, transactionHash: sampleTxHash }]);
        return {
          communityId,
          posts: [
            {
              manifest: {
                schema: "pirate.song-manifest/1" as const,
                postId: samplePostId,
                authorId,
                title: "Harbor Midnight Dub",
                language: "en",
                rating: "clean" as const,
                publishedAt: "2026-12-28T00:00:00Z",
              },
              artist: "Sound Harbor Collective",
              audioUrl: `/api/public/posts/${samplePostId}/audio`,
              postUrl: `/#song-${samplePostId}`,
              transactionHash: sampleTxHash,
            },
          ],
        };
      },
    };
    const saveProfileRes = await communityProfilesApi(
      new Request(`${communityOrigin}/api/profile/owner`, {
        method: "PUT",
        headers: {
          origin: communityOrigin,
          cookie,
          "x-csrf-token": ver.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mutationId: "22222222-2222-4222-8222-222222222222",
          expectedRevision: 0,
          displayName: "Harbor Selector",
          bio: "Live vinyl sets from the breakwater.",
          avatarRef: null,
          coverRef: null,
        }),
      }),
      profileApiPorts as never,
    );
    assert.equal(saveProfileRes?.status, 200, "real communityProfilesApi profile save must succeed");

    // Mount real `communityProfilesApi` over private loopback HTTPS (matching a real server behind Caddy:
    // uses a local CA cert + TLS server name and passes `https://${req.headers.host}${req.url}` UNCHANGED!).
    const upstreamServerName = "community-upstream.local";
    const upstreamKey = generateProfileHostKeyPair();
    const upstreamCert = mintExactNameCertificate({ hostname: upstreamServerName, keyMaterial: upstreamKey });
    const upstreamCaFile = join(scratchDir, "upstream-ca.pem");
    writeFileSync(upstreamCaFile, upstreamCert.certPem, "utf8");
    siteServer = createHttpsServer(
      { key: upstreamKey.privateKeyPem, cert: upstreamCert.certPem, minVersion: "TLSv1.3" },
      async (req, res) => {
        try {
          // Pass `https://${req.headers.host}${req.url}` unchanged (no URL rewriting!) so real `wrong_host` enforcement runs!
          const exactUrl = `https://${req.headers.host ?? ""}${req.url ?? "/"}`;
          const webReq = new Request(exactUrl, { method: req.method ?? "GET" });
          const out = await communityProfilesApi(webReq, profileApiPorts as never);
          if (!out) {
            res.writeHead(404).end();
            return;
          }
          const buf = Buffer.from(await out.arrayBuffer());
          const headers: Record<string, string> = {};
          out.headers.forEach((v, k) => {
            headers[k] = v;
          });
          res.writeHead(out.status, headers);
          res.end(buf);
        } catch (err) {
          res.writeHead(500).end(err instanceof Error ? err.message : String(err));
        }
      },
    );
    await new Promise<void>((resolve) => siteServer!.listen(sitePort, "127.0.0.1", resolve));
    const siteUpstream = {
      upstreamUrl: `https://127.0.0.1:${sitePort}`,
      upstreamCaFile,
      upstreamServerName,
    };

    // 4. Shared profile host keypair (one fixed ECDSA P-256 key -> one TLSA 3 1 1 across ALL TLDs).
    const profileKey = generateProfileHostKeyPair();
    const entranceTlsa = `3 1 1 ${"cd".repeat(32)}`;
    const certSecret = randomBytes(16).toString("hex");

    const submitRegistryAction = async (action: PlannedRegistryAction): Promise<Hex> => {
      const account = action.callerRole === "operator" ? stack.accounts.operatorB : stack.accounts.admin;
      const hash = await walletFor(account).sendTransaction({ to: action.to, data: action.calldata, value: 0n });
      const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      return hash;
    };

    const provisionAndAdmitTld = async (tld: string, includeClub: boolean) => {
      // Use the real `prepare` CLI command (dry-run first -> 0 writes, then `--execute` -> signed zone + HNS records)!
      const prepCfgPath = join(scratchDir, `prepare-${tld}.json`);
      writeFileSync(
        prepCfgPath,
        JSON.stringify({
          tld,
          pdns: { apiBaseUrl: `http://127.0.0.1:${pdns.apiPort}`, apiKey: pdnsApiKey },
          nameservers: [`ns1.${tld}.`],
          glue: [{ name: `ns1.${tld}.`, type: "A", address: pdnsIp }],
          ...(includeClub
            ? {
                extraStaticRrsets: [
                  { name: `club.${tld}.`, type: "A", ttl: 300, records: ["127.0.0.1"] },
                  { name: `_443._tcp.club.${tld}.`, type: "TLSA", ttl: 300, records: [entranceTlsa] },
                ],
                reservedLabels: ["club", "admin"],
              }
            : { reservedLabels: ["admin"] }),
        }),
        "utf8",
      );
      const dryOut = JSON.parse(
        execFileSync(process.execPath, [ADMISSION_CLI_SCRIPT, "prepare", "--config", prepCfgPath], { encoding: "utf8" }),
      ) as PrepareNewTldZoneResult;
      assert.equal(dryOut.dryRun, true);
      assert.equal(dryOut.action, "planned");
      assert.equal(dryOut.hnsRecords, null, `prepare dry-run must omit hnsRecords until --execute creates DS`);
      assert.equal((await pdns.client.getZone(`${tld}.`)).status, 404, `prepare dry-run must not write ${tld}. to PowerDNS`);

      const execOut = JSON.parse(
        execFileSync(process.execPath, [ADMISSION_CLI_SCRIPT, "prepare", "--config", prepCfgPath, "--execute"], {
          encoding: "utf8",
        }),
      ) as PrepareNewTldZoneResult;
      assert.equal(execOut.dryRun, false);
      assert.equal(execOut.action, "created");
      assert.ok(execOut.hnsRecords, `prepare --execute must return complete hnsRecords including DS`);
      const sha256Ds = execOut.dsRecords.filter((d) => d.digestType === 2);
      assert.equal(sha256Ds.length, 1);
      const ds = sha256Ds[0]!;

      // Register TLD in real `hsd` regtest directly using `execOut.hnsRecords` printed by `prepare --execute`!
      await registerHsdTld(hsd, miningAddr, tld, execOut.hnsRecords);

      // Verify REAL `hsd` holder address (proving `{ version, hash, string }` extraction works on real hsd!),
      // real `hsd.observeParent`, and real PowerDNS 5.1 DNSSEC RRSIG probe before admitting!
      const nowSec = Math.floor(Date.now() / 1000);
      const [holder, parentObs, zoneHealth] = await Promise.all([
        observeHsdTldHolder(hsd, tld),
        hsd.observeParent(tld, nowSec),
        probeAuthoritativeZoneHealth({
          endpoints: [{ host: "127.0.0.1", port: pdns.dnsPort, delegatedAddress: pdnsIp }],
          allowLocalForwardingOverride: true,
          zone: `${tld}.`,
          requiredPayloads: [{ name: `${tld}.`, type: "NS" }],
          nowSeconds: nowSec,
        }),
      ]);
      assert.ok(holder && holder.holderAddress.startsWith("rs1"), `real hsd holder address missing for ${tld}: ${JSON.stringify(holder)}`);
      assert.equal(zoneHealth.dnssecValid, true, `PowerDNS DNSSEC probe failed for ${tld}: ${zoneHealth.detail}`);

      const authHash = keccak256(stringToHex(`live-j-auth-${tld}`));
      const evidenceHash = keccak256(stringToHex(`live-j-ev-${tld}`));
      const installationId = keccak256(stringToHex(`live-j-inst-${tld}`));
      const scopeEvidenceHash = keccak256(stringToHex(`live-j-scope-ev-${tld}`));
      const nsId = sharedNamespaceIdFor(tld);
      const nowBig = await stack.currentNow();
      const checkerEpoch = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "checkerEpoch",
      })) as bigint;
      const att: NamespaceAttestationV5 = {
        action: AttestationActionV5.Open,
        namespaceId: nsId,
        controller: stack.accounts.admin.address,
        authorizationHash: authHash,
        evidenceHash,
        observedAt: nowBig,
        validUntil: nowBig + 30n * 86400n,
        submitBy: nowBig + 4n * 3600n,
        checkerEpoch,
        expectedRevision: 0n,
      };
      const sigs = await stack.signAttestation(att);

      const plan = await planTldOpenV5(await stack.sourceOptions(), {
        tld,
        controller: stack.accounts.admin.address,
        operator: stack.accounts.operatorB.address,
        payee: stack.accounts.payeeB.address,
        maxPirateFeeBps: 1000,
        annualRenewalPrice: 5_000_000n,
        namespaceClaimLimit: 500n,
        minFreeLabelLength: 8,
        ...(includeClub ? { entranceHostname: `club.${tld}` } : {}),
        reservedLabels: ["admin"],
        attestation: att,
        checkerSignatures: sigs,
        hnsVerification: {
          network: "regtest",
          observedHolderAddress: holder.holderAddress,
          expectedNsTargets: [`ns1.${tld}.`],
          expectedGlueAddresses: [pdnsIp],
          parentObservation: parentObs,
          zoneHealth,
        },
        scope: {
          communityId,
          installationId,
          evidenceHash: scopeEvidenceHash,
          submitter: stack.accounts.submitter.address,
          grantSigner: stack.accounts.grantSigner.address,
          totalClaimLimit: 250n,
        },
      });
      assert.equal(plan.status, "ready", `admission blocked for ${tld}: ${plan.reasons.join(",")}`);
      await executePlannedRegistryActions(plan.actions, submitRegistryAction);
      await stack.settle();

      return {
        tld,
        namespaceId: sharedNamespaceIdFor(tld),
        authHash,
        holder,
        ds,
        scopeAuth: {
          namespaceId: sharedNamespaceIdFor(tld),
          communityId,
          installationId,
          controller: stack.accounts.admin.address,
          namespaceAuthorizationHash: authHash,
          namespaceAuthorizationRevision: 1n,
          evidenceHash: scopeEvidenceHash,
        },
      };
    };

    // 5. Admit ONLY the 1st TLD (`testtld`) before starting the permanent services!
    const tld1 = await provisionAndAdmitTld("testtld", true);

    const makeProofs = (tld: string, authHash: Hex, scopeEvidence: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        const parent = await hsd.observeParent(tld);
        assert.equal(parent.rootExists, true, `${tld} must be CLOSED in real hsd`);
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash: scopeEvidence, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });
    const proofsByTld: Record<string, V4ScopeProofPort> = {
      testtld: makeProofs("testtld", tld1.authHash, tld1.scopeAuth.evidenceHash),
    };

    // 6. Start real claim server (with ONLY `testtld` initially!), backed by `claims.sqlite` (DELETE mode).
    let grantSignCount = 0;
    claimServer = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        sqlitePath: claimsDbPath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: tld1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("live-j-budget-1")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: {
          audience,
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [{ issuer: "community-live", communityId, publicKeyPem: issuerPubPem, keyId: "k1" }],
        },
        suggestMaxAttempts: 6,
      },
      proofsByTld,
      sourceOptions: stack.sourceOptions,
      signGrant: (td) => {
        grantSignCount += 1;
        return stack.accounts.grantSigner.signTypedData(td as never);
      },
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => {
        await stack.settle();
      },
    });

    // 7. Start permanent DNS updater (`MultiTldZoneSyncRunner.startInterval`) with REAL server settings:
    //    `hsd`, `authorityProbe`, AND `dsLifecycle.stateFilePath` (with ONLY `testtld` in initial config)!
    const baseStateFilePath = join(scratchDir, "ds-lifecycle-state.json");
    const makeSyncConfig = () =>
      parseMultiZoneSyncConfig({
        mode: "interval",
        intervalSeconds: 1,
        claimsDbPath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        pdns: { apiBaseUrl: `http://127.0.0.1:${pdns.apiPort}`, apiKey: pdnsApiKey },
        publishOptions: { deletionPolicy: "authoritative-full-zone" },
        hsd: {
          nodeUrl: `http://127.0.0.1:${hsdRpcPort}/`,
          apiKey: hsdApiKey,
          expectedNetwork: "regtest",
          expectedNamespaceAuthorizationHash: tld1.authHash,
        },
        authorityProbe: {
          endpoints: [{ host: "127.0.0.1", port: pdns.dnsPort, delegatedAddress: pdnsIp }],
          allowLocalForwardingOverride: true,
        },
        dsLifecycle: {
          network: "regtest",
          maxObservationAgeSeconds: 300,
          stateFilePath: baseStateFilePath,
        },
        tld: "testtld",
        zonePolicy: {
          zone: "testtld.",
          nameservers: ["ns1.testtld."],
          glue: [{ name: "ns1.testtld.", type: "A", address: pdnsIp }],
          reservedLabels: ["club", "admin"],
          extraStaticRrsets: [
            { name: "club.testtld.", type: "A", ttl: 300, records: ["127.0.0.1"] },
            { name: "_443._tcp.club.testtld.", type: "TLSA", ttl: 300, records: [entranceTlsa] },
          ],
          defaultProfileHost: {
            ipv4Addresses: ["127.0.0.1"],
            tlsaSpkiSha256: [profileKey.spkiSha256],
            ttl: 2,
          },
        },
      });
    const syncCountByTld = new Map<string, number>();
    const startUpdater = () => {
      const runner = new MultiTldZoneSyncRunner({
        config: makeSyncConfig(),
        sourceOptionsForTld: () => stack.sourceOptions,
      });
      const loop = runner.startInterval({
        intervalMs: 400,
        onCycle: (tld) => {
          syncCountByTld.set(tld, (syncCountByTld.get(tld) ?? 0) + 1);
        },
        onError: (tld, err) => {
          console.error(`[live-journey zone-sync error ${tld}]`, err instanceof Error ? err.message : String(err));
        },
      });
      return { runner, loop };
    };
    let updater = startUpdater();
    zoneLoop = updater.loop;

    // 8. Start real profile host in `caddy-loopback` mode backed ONLY by read-only `claimsDbPath`
    //    and the community site's private loopback HTTPS upstream (`siteUpstream`, matching Caddy).
    const profileChain = createV4ProfileChainPort(stack.sourceOptions, { freshTtlMs: 0, staleGraceMs: 0 });
    profileHost = await startPirateProfileHost({
      mode: "caddy-loopback",
      host: "127.0.0.1",
      port: profilePort,
      certPort,
      certSecret,
      communityName: "Sound Harbor",
      communityOrigin,
      claimsDbPath,
      excludedHostnames: ["club.testtld"],
      keyMaterial: profileKey,
      lookup: createCommunityApiProfileHostLookup({
        claimsDbPath,
        communityOrigin,
        siteUpstream,
      }),
      chain: profileChain,
    });
    assert.ok(profileHost.certUrl);

    // 9. Start real pinned Caddy v2.11.9 pointing at our `get_certificate` secret endpoint + loopback HTTP profile host!
    const caddyDir = join(scratchDir, "caddy");
    mkdirSync(caddyDir, { recursive: true });
    const caddyfilePath = join(caddyDir, "Caddyfile");
    writeFileSync(
      caddyfilePath,
      `{\n  admin off\n  skip_install_trust\n  local_certs\n  auto_https disable_redirects\n  storage file_system ${join(caddyDir, "store")}\n}\nhttps://:${caddyPort} {\n  bind 127.0.0.1\n  tls {\n    get_certificate http ${profileHost.certUrl}\n  }\n  reverse_proxy 127.0.0.1:${profileHost.port}\n}\n`,
      "utf8",
    );
    let caddyLog = "";
    caddyProc = spawn(CADDY_BIN, ["run", "--config", caddyfilePath, "--adapter", "caddyfile"], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: process.env.PATH!, HOME: caddyDir },
    });
    caddyProc.stderr?.on("data", (d) => {
      caddyLog += d.toString("utf8");
    });
    await waitForReady(
      async () => caddyLog.includes("serving initial configuration"),
      `real pinned Caddy v2.11.9 (${caddyLog.slice(0, 200)})`,
    );

    // Helper: Claim through real same-origin proxy (mints Ed25519 JWT with `author_id` from SIWE session!).
    const proxyPorts = {
      db: runtime.db,
      context: authCtx,
      proxyConfig: {
        claimServiceBaseUrl: claimServer.url,
        issuer: "community-live",
        audience,
        communityId,
        keyId: "k1",
        signingKeyPem: issuerPrivPem,
      },
    };
    const claimViaProxy = async (idempotencyKey: string, label: string, tld: string): Promise<PirateClaimView> => {
      const res = await pirateNamesCommunityProxyApi(
        new Request(`${communityOrigin}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            origin: communityOrigin,
            cookie,
            "x-csrf-token": ver.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({ idempotencyKey, label, tld }),
        }),
        proxyPorts,
      );
      if (!res || res.status !== 200) {
        throw new Error(`claim ${label}.${tld} failed: ${res?.status} ${res ? await res.text() : ""}`);
      }
      const view = (await res.json()) as PirateClaimView;
      assert.equal(view.state, "consumed");
      return view;
    };

    // Helper: Wait for the running permanent updater to publish the record in PowerDNS 5.1
    // (avoiding poisoning hsd's negative cache before sync), then query real `hsd` 8.0.0
    // DNSSEC-validating recursive resolver and open the page through real Caddy using those DNS answers!
    const resolveHsdAndOpenViaCaddy = async (label: string, tld: string) => {
      const fqdn = `${label}.${tld}.`;
      const tlsaFqdn = `_443._tcp.${label}.${tld}.`;
      await waitForReady(async () => {
        const z = await pdns.client.getZone(`${tld}.`);
        if (!z.data) return false;
        const rrsets = z.data.rrsets ?? [];
        return (
          rrsets.some((r) => r.name.toLowerCase() === fqdn && r.type.toUpperCase() === "A") &&
          rrsets.some((r) => r.name.toLowerCase() === tlsaFqdn && r.type.toUpperCase() === "TLSA")
        );
      }, `running updater publishing ${fqdn} and ${tlsaFqdn} into real PowerDNS 5.1`, 20_000);

      let aIp = "";
      let tlsaStr = "";
      let lastDiag = "";
      await waitForReady(async () => {
        const [aRes, tRes] = await Promise.all([
          queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: fqdn, type: "A", rd: true, dnssecOk: true }),
          queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: tlsaFqdn, type: "TLSA", rd: true, dnssecOk: true }),
        ]);
        lastDiag = `A=${aRes.rcode}(ad=${aRes.ad},n=${aRes.answers.length}) TLSA=${tRes.rcode}(ad=${tRes.ad},n=${tRes.answers.length})`;
        if (aRes.rcode !== "NOERROR" || !aRes.ad || tRes.rcode !== "NOERROR" || !tRes.ad) return false;
        const aAns = aRes.answers.find((a) => a.type === DNS_TYPE_CODES.A);
        const tAns = tRes.answers.find((a) => a.type === DNS_TYPE_CODES.TLSA);
        if (!aAns || !tAns || typeof aAns.decoded !== "string" || !tAns.decoded || typeof tAns.decoded !== "object") {
          return false;
        }
        const t = tAns.decoded as ParsedTlsa;
        aIp = aAns.decoded;
        tlsaStr = `${t.usage} ${t.selector} ${t.matchingType} ${t.certificateAssociationData}`;
        return true;
      }, `real hsd DNSSEC AD=true for ${fqdn} and ${tlsaFqdn} (last=${lastDiag})`, 25_000);

      const page = await openHttpsViaCaddyAndVerifyDane({
        connectHost: aIp,
        connectPort: caddyPort,
        hostname: `${label}.${tld}`,
        expectedTlsaString: tlsaStr,
      });
      return { ip: aIp, tlsa: tlsaStr, page };
    };

    // --- JOURNEY STEP 0: A 1-emoji name (`🌊` / `xn--qg8h`) MUST be refused BEFORE anything is signed! ---
    const signCountBeforeOneEmoji = grantSignCount;
    for (const oneEmoji of ["🌊", "xn--qg8h"]) {
      const qRes = await pirateNamesCommunityProxyApi(
        new Request(`${communityOrigin}/api/pirate-names/quote?label=${encodeURIComponent(oneEmoji)}&tld=testtld`, {
          method: "GET",
          headers: { cookie },
        }),
        proxyPorts,
      );
      assert.equal(qRes?.status, 422, `1-emoji quote (${oneEmoji}) must return 422 before signing`);
      const cRes = await pirateNamesCommunityProxyApi(
        new Request(`${communityOrigin}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            origin: communityOrigin,
            cookie,
            "x-csrf-token": ver.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({ idempotencyKey: `live-journey-refuse-emoji-${oneEmoji.length}`, label: oneEmoji, tld: "testtld" }),
        }),
        proxyPorts,
      );
      assert.equal(cRes?.status, 422, `1-emoji claim (${oneEmoji}) must return 422 before signing`);
    }
    assert.equal(grantSignCount, signCountBeforeOneEmoji, "1-emoji refusal must occur BEFORE anything is signed");

    // --- JOURNEY STEP 1: Claim `sailor01.testtld`, resolve via real hsd (AD=true), open via real Caddy ---
    await claimViaProxy("live-journey-claim-01", "sailor01", "testtld");
    const visit1 = await resolveHsdAndOpenViaCaddy("sailor01", "testtld");
    assert.equal(visit1.ip, "127.0.0.1");
    assert.equal(visit1.tlsa, profileKey.tlsaRecord);
    assert.match(visit1.page.statusLine, /^HTTP\/1\.1 200 OK/);
    assert.equal(visit1.page.peerSan, "DNS:sailor01.testtld");
    assert.equal(visit1.page.peerSpkiSha256, profileKey.spkiSha256);
    assert.ok(!/set-cookie:/i.test(visit1.page.headersRaw), "profile page must be cookie-free");
    assert.match(visit1.page.body, /data-profile-kind="profile"/);
    assert.match(visit1.page.body, /Harbor Selector/);
    assert.match(visit1.page.body, /Harbor Midnight Dub/);

    // Verify `club.testtld` entrance record stays intact in real hsd (`AD=true`).
    const clubA = await queryDnsUdp({
      host: "127.0.0.1",
      port: hsdRsPort,
      name: "club.testtld.",
      type: "A",
      rd: true,
      dnssecOk: true,
    });
    assert.equal(clubA.rcode, "NOERROR");
    assert.equal(clubA.ad, true);
    assert.equal(clubA.answers.find((a) => a.type === DNS_TYPE_CODES.A)?.decoded, "127.0.0.1");

    // --- JOURNEY STEP 2: Add `secondtld` WHILE EVERYTHING RUNS (ZERO RESTARTS OF UPDATER, PROFILE HOST, OR CADDY!) ---
    const tld2 = await provisionAndAdmitTld("secondtld", false);
    const proofs2 = makeProofs("secondtld", tld2.authHash, tld2.scopeAuth.evidenceHash);
    proofsByTld.secondtld = proofs2;
    await claimServer.addTld(
      {
        tld: "secondtld",
        authorization: tld2.scopeAuth,
        claimsEnabled: true,
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("live-j-budget-2")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
      },
      { proofs: proofs2 },
    );
    await claimViaProxy("live-journey-claim-02", "mariner2", "secondtld");

    // Notice: we NEVER touch `zoneRunner`, `profileHost`, or `caddyProc`!
    // The running interval updater discovers `secondtld` from `pirate_v4_tlds` (with zone_policy_json = NULL!),
    // derives its zone from community settings, syncs `mariner2.secondtld` into real PowerDNS 5.1,
    // real `hsd` validates `AD=true`, and real Caddy mints the exact-name cert via `get_certificate`!
    const visit2 = await resolveHsdAndOpenViaCaddy("mariner2", "secondtld");
    assert.equal(visit2.ip, "127.0.0.1");
    assert.equal(visit2.tlsa, profileKey.tlsaRecord);
    assert.match(visit2.page.statusLine, /^HTTP\/1\.1 200 OK/);
    assert.equal(visit2.page.peerSan, "DNS:mariner2.secondtld");
    assert.equal(visit2.page.peerSpkiSha256, profileKey.spkiSha256);
    assert.match(visit2.page.body, /data-profile-kind="profile"/);
    assert.match(visit2.page.body, /Harbor Selector/);

    // --- JOURNEY STEP 2a: Add an EMOJI TLD (`xn--qg8h`, 🌊) AND claim an 8-emoji name WHILE EVERYTHING RUNS! ---
    const emojiTld = "xn--qg8h";
    const emojiLabelInput = "🌊🔥❤️🇳🇱👍🏽1️⃣🎧🌙";
    const emojiLabelAscii = "xn--1-2sn360a5p05cja68nfd94cbwhy35e";
    const expectedEmojiShown = "🌊\ufe0f🔥\ufe0f❤️🇳🇱👍🏽1️⃣🎧\ufe0f🌙\ufe0f.🌊\ufe0f";
    const tldEmoji = await provisionAndAdmitTld(emojiTld, false);
    const proofsEmoji = makeProofs(emojiTld, tldEmoji.authHash, tldEmoji.scopeAuth.evidenceHash);
    proofsByTld[emojiTld] = proofsEmoji;
    await claimServer.addTld(
      {
        tld: emojiTld,
        authorization: tldEmoji.scopeAuth,
        claimsEnabled: true,
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("live-j-budget-emoji")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
      },
      { proofs: proofsEmoji },
    );
    const emojiClaimView = await claimViaProxy("live-journey-claim-emoji-03", emojiLabelInput, emojiTld);
    assert.equal(emojiClaimView.label, emojiLabelAscii);
    assert.equal(emojiClaimView.tld, emojiTld);
    assert.equal(emojiClaimView.shownName, expectedEmojiShown);

    const visitEmoji = await resolveHsdAndOpenViaCaddy(emojiLabelAscii, emojiTld);
    assert.equal(visitEmoji.ip, "127.0.0.1");
    assert.equal(visitEmoji.tlsa, profileKey.tlsaRecord);
    assert.match(visitEmoji.page.statusLine, /^HTTP\/1\.1 200 OK/);
    assert.equal(visitEmoji.page.peerSan, `DNS:${emojiLabelAscii}.${emojiTld}`);
    assert.equal(visitEmoji.page.peerSpkiSha256, profileKey.spkiSha256);
    assert.ok(!/set-cookie:/i.test(visitEmoji.page.headersRaw), "emoji profile page must be cookie-free");
    assert.match(visitEmoji.page.body, /data-profile-kind="profile"/);
    assert.ok(
      visitEmoji.page.body.includes(`data-hostname="${emojiLabelAscii}.${emojiTld}"`),
      "technical data-hostname attribute must keep ASCII address",
    );
    assert.ok(
      visitEmoji.page.body.includes(`<title>Harbor Selector (${expectedEmojiShown})</title>`),
      "emoji profile page title must render readable shownName",
    );
    assert.ok(
      visitEmoji.page.body.includes(`<p class="handle">${expectedEmojiShown}</p>`),
      "emoji profile page handle line must render readable shownName",
    );
    assert.match(visitEmoji.page.body, /Harbor Selector/);

    // --- JOURNEY STEP 2b: Verify per-TLD DS state files AND restart the real-settings DNS updater cleanly! ---
    const stateFile1 = derivePerTldStateFilePath(baseStateFilePath, "testtld");
    const stateFile2 = derivePerTldStateFilePath(baseStateFilePath, "secondtld");
    await waitForReady(
      async () => existsSync(stateFile1) && existsSync(stateFile2),
      "per-TLD DS lifecycle state files persisted for testtld and secondtld",
      15_000,
    );
    assert.equal(JSON.parse(readFileSync(stateFile1, "utf8")).tld, "testtld");
    assert.equal(JSON.parse(readFileSync(stateFile2, "utf8")).tld, "secondtld");
    await updater.loop.stop();
    const preRestartTest = syncCountByTld.get("testtld") ?? 0;
    const preRestartSecond = syncCountByTld.get("secondtld") ?? 0;
    updater = startUpdater();
    zoneLoop = updater.loop;
    await waitForReady(
      async () =>
        (syncCountByTld.get("testtld") ?? 0) > preRestartTest &&
        (syncCountByTld.get("secondtld") ?? 0) > preRestartSecond,
      "restarted DNS updater syncing both testtld and secondtld from per-TLD state files",
      15_000,
    );

    // --- JOURNEY STEP 3: Real Handshake `sendupdate` changes owner UTXO while preserving holderAddress! ---
    await hsd.wallet("sendupdate", [
      "testtld",
      {
        records: [
          { type: "GLUE4", ns: "ns1.testtld.", address: pdnsIp },
          {
            type: "DS",
            keyTag: tld1.ds.keyTag,
            algorithm: tld1.ds.algorithm,
            digestType: tld1.ds.digestType,
            digest: tld1.ds.digest,
          },
          { type: "TXT", txt: ["v=pirate-renewed-continuity"] },
        ],
      },
    ]);
    await hsd.node("generatetoaddress", [15, miningAddr]);
    const holderAfterUpdate = await observeHsdTldHolder(hsd, "testtld");
    assert.ok(holderAfterUpdate);
    assert.notEqual(holderAfterUpdate.outpoint, tld1.holder.outpoint, "real HNS update must produce a new owner UTXO outpoint");
    assert.equal(holderAfterUpdate.holderAddress, tld1.holder.holderAddress, "real HNS update must preserve bech32 owner address");

    const nowSecRefresh = Math.floor(Date.now() / 1000);
    const [parentAfterUpdate, healthAfterUpdate] = await Promise.all([
      hsd.observeParent("testtld", nowSecRefresh),
      probeAuthoritativeZoneHealth({
        endpoints: [{ host: "127.0.0.1", port: pdns.dnsPort, delegatedAddress: pdnsIp }],
        allowLocalForwardingOverride: true,
        zone: "testtld.",
        requiredPayloads: [{ name: "testtld.", type: "NS" }],
        nowSeconds: nowSecRefresh,
      }),
    ]);
    assert.equal(parentAfterUpdate.rootExists, true);
    assert.equal(healthAfterUpdate.dnssecValid, true);
    const refreshCheck = await planTldRefreshV5(await stack.sourceOptions(), {
      tld: "testtld",
      collectRefreshQuorum: async () => {
        throw new Error("should not call checkers while fresh");
      },
    });
    assert.equal(refreshCheck.status, "fresh", `real HNS update must stay fresh: ${refreshCheck.reasons.join(",")}`);

    // --- JOURNEY STEP 4: Transfer `sailor01.testtld` -> plain page via Caddy & NXDOMAIN (AD=true) in real hsd! ---
    const tokenId1 = sharedTokenIdFor(sharedNameKeyFor(tld1.namespaceId, "sailor01"), 1n);
    const txXfer = await walletFor(member1Wallet).writeContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "transferFrom",
      args: [member1Wallet.address, member2Wallet.address, tokenId1],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: txXfer });
    await stack.settle();

    // Direct Caddy visit now renders plain page (never leaks Member 1 or Member 2).
    const postXferPage = await openHttpsViaCaddyAndVerifyDane({
      connectHost: "127.0.0.1",
      connectPort: caddyPort,
      hostname: "sailor01.testtld",
      expectedTlsaString: profileKey.tlsaRecord,
    });
    assert.match(postXferPage.body, /data-profile-kind="plain"/);
    assert.ok(!postXferPage.body.includes("Harbor Selector"));

    // Running updater removes BOTH A and _443._tcp TLSA from real PowerDNS 5.1 -> real hsd validates NXDOMAIN (AD=true)!
    await waitForReady(async () => {
      const [aRes, tRes] = await Promise.all([
        queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "sailor01.testtld.", type: "A", rd: true, dnssecOk: true }),
        queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "_443._tcp.sailor01.testtld.", type: "TLSA", rd: true, dnssecOk: true }),
      ]);
      return aRes.rcode === "NXDOMAIN" && aRes.ad && tRes.rcode === "NXDOMAIN" && tRes.ad;
    }, "real hsd DNSSEC NXDOMAIN AD=true after ERC-721 transfer", 25_000);

    const artifact = {
      schema: "pirate.member-names-live-daemon-journey/1",
      verifiedAtIso: new Date().toISOString(),
      daemons: {
        caddy: CADDY_BIN,
        powerdnsImage: PDNS_IMAGE,
        hsd: `${HSD_CONTAINER_IMAGE} + ${HSD_NODE_MODULES}/hsd/bin/hsd`,
      },
      profileHostTlsa: profileKey.tlsaRecord,
      visits: {
        sailor01: { ip: visit1.ip, tlsa: visit1.tlsa, san: visit1.page.peerSan, protocol: visit1.page.tlsProtocol },
        mariner2: { ip: visit2.ip, tlsa: visit2.tlsa, san: visit2.page.peerSan, protocol: visit2.page.tlsProtocol },
        emoji8: { ip: visitEmoji.ip, tlsa: visitEmoji.tlsa, san: visitEmoji.page.peerSan, protocol: visitEmoji.page.tlsProtocol },
      },
      hsdContinuityProof: {
        holderAddress: tld1.holder.holderAddress,
        outpointBeforeUpdate: tld1.holder.outpoint,
        outpointAfterUpdate: holderAfterUpdate.outpoint,
        refreshStatus: refreshCheck.status,
      },
      checksPassed: [
        "real_prepare_cli_dry_run_and_execute",
        "real_hsd_holder_address_object_extraction",
        "real_pdns_dnssec_and_hsd_ad_true",
        "v5_one_emoji_refused_before_signing",
        "real_caddy_get_certificate_server_name_and_secret_path",
        "real_https_community_upstream_without_url_rewrite",
        "live_second_tld_discovered_without_restart",
        "v5_live_emoji_tld_and_emoji_name_end_to_end",
        "real_server_dns_updater_per_tld_state_files_survive_restart",
        "real_hsd_update_utxo_change_preserves_holder_address",
        "erc721_transfer_plain_page_and_hsd_nxdomain_ad_true",
      ],
    };
    if (values.out) {
      mkdirSync(dirname(values.out), { recursive: true });
      writeFileSync(values.out, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    }
    process.stdout.write(`${JSON.stringify(artifact, null, 2)}\n`);
  } finally {
    await zoneLoop?.stop().catch(() => {});
    if (caddyProc && caddyProc.exitCode === null) {
      caddyProc.kill("SIGTERM");
      await new Promise<void>((r) => caddyProc!.once("exit", () => r()));
    }
    await profileHost?.close().catch(() => {});
    await claimServer?.close().catch(() => {});
    if (siteServer) {
      await new Promise<void>((r) => {
        siteServer!.closeAllConnections();
        siteServer!.close(() => r());
      });
    }
    try {
      docker(["rm", "-f", hsdName]);
    } catch {}
    try {
      docker(["rm", "-f", pdnsName]);
    } catch {}
    if (bridgeCreated) {
      try {
        docker(["network", "rm", netName]);
      } catch {}
    }
    await runtime.dispose().catch(() => {});
    await stack.dispose().catch(() => {});
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
