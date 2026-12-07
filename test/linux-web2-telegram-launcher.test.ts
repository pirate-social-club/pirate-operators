import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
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
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { openInstalledCommunitySpeech } from "../deploy/linux/community-speech-bootstrap.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  applyWeb2TelegramToGraph,
  validateWeb2TelegramPolicy,
  verifyWeb2TelegramSecretCustody,
  web2TelegramUsesSpeechService,
  type Web2TelegramPolicySelection,
} from "../deploy/linux/web2-telegram-release.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import {
  ABSENT_REGISTRATION,
  validatePost,
} from "../packages/community/post-manifest.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { publicReferenceAudioKey } from "../services/public-reference-audio.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

const execFileAsync = promisify(execFile);
const WORKSPACE_ROOT = process.cwd();

const BOT_ID = "9121969577";
const BOT_TOKEN = `${BOT_ID}:FixtureLauncherBotToken_0123456789abcde`;
const WEBHOOK_SECRET = "FixtureLauncherWebhookSecret_0123456789abcdef01234";
const SIM_SPEECH_API_KEY = "sk_fixture_vault_only_speech_key_9988776655";

const TWELVE_STUDY_LINES = [
  "Morning light crosses the harbor wall",
  "Steady rhythm carries the simple tune",
  "Listen closely to every clear word",
  "Repeat the melody with calm breath",
  "Silver waves roll past the stone pier",
  "Quiet streets wake before the rain",
  "Open windows welcome the cool breeze",
  "Footsteps echo down the narrow lane",
  "Lanterns glow beside the market gate",
  "Warm strings answer the distant drum",
  "Fresh clouds drift over the northern hill",
  "Evening bells close the busy square",
].join("\n");

function shaHex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function shaFile(filePath: string): Promise<string> {
  return shaHex(await readFile(filePath));
}

function makeOggBytes(label: string): Uint8Array<ArrayBuffer> {
  const payload = Buffer.from(`OggS\x00\x02${label.padEnd(64, ".")}`, "utf8");
  const out = new Uint8Array(new ArrayBuffer(payload.length));
  out.set(payload);
  return out;
}

async function reservePort(host = "127.0.0.1"): Promise<number> {
  const srv = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  assert(addr && typeof addr !== "string");
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function httpsCall(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}) {
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        servername: input.serverName,
        ca: input.ca,
        method: input.method ?? "GET",
        path: input.path,
        headers: {
          host: input.host,
          ...(input.headers ?? {}),
        },
        timeout: 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("https_call_timeout")));
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

function unixPost(
  socketPath: string,
  path: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path, method: "POST", timeout: 20_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("unix_post_timeout")));
    req.end();
  });
}

async function waitForUnixPost(
  socketPath: string,
  path: string,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await unixPost(socketPath, path);
      if (res.status === 200) return res;
      lastError = new Error(`unix_status_${res.status}:${res.body}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw lastError instanceof Error ? lastError : new Error("unix_socket_timeout");
}

async function waitForCondition(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  label = "condition",
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout_waiting_for_${label}`);
}

async function findFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await findFilesRecursive(full)));
    else out.push(full);
  }
  return out;
}

async function restoreWritableDir(dir: string) {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritableDir(target);
      else if (entry.isFile()) await chmod(target, 0o600).catch(() => {});
    }
  } catch {
    // Best-effort cleanup for sealed release trees.
  }
}

const RFC1918_RE = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;

async function ensureRfc1918Peer(): Promise<{
  peer: string;
  cleanup: () => Promise<void>;
}> {
  const all = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  const external = all.find(
    (entry) =>
      entry.family === "IPv4" &&
      !entry.internal &&
      RFC1918_RE.test(entry.address),
  );
  if (external) return { peer: external.address, cleanup: async () => {} };
  const internal = all.find(
    (entry) => entry.family === "IPv4" && RFC1918_RE.test(entry.address),
  );
  if (internal) return { peer: internal.address, cleanup: async () => {} };
  const peer = `10.254.${1 + (process.pid % 250)}.${1 + (randomBytes(1)[0]! % 250)}`;
  await execFileAsync("ip", ["addr", "add", `${peer}/32`, "dev", "lo"]);
  return {
    peer,
    cleanup: async () => {
      await execFileAsync("ip", ["addr", "del", `${peer}/32`, "dev", "lo"]).catch(
        () => {},
      );
    },
  };
}

test("opt-in Telegram Web2 policy enforces closed fields, secret custody, disabled opt-out, and speech service mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pw2-tg-pol-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tokenFile = join(dir, "bot.token");
  const secretFile = join(dir, "webhook.secret");
  const tgRoot = join(dir, "tg-state");
  await mkdir(tgRoot, { mode: 0o700 });
  await writeFile(tokenFile, `${BOT_TOKEN}\n`, { mode: 0o600 });
  await writeFile(secretFile, `${WEBHOOK_SECRET}\n`, { mode: 0o600 });

  const baseGraph: NativeGraph = {
    installationId: "inst-1",
    durableScope: "a".repeat(64),
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      configuration: join(dir, "cfg"),
      database: join(dir, "db"),
      objects: join(dir, "obj"),
      jobs: join(dir, "jobs"),
      scheduler: join(dir, "sched"),
      readiness: join(dir, "rdy"),
    },
    socket: join(dir, "c.sock"),
    applicationBindings: [],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: "a".repeat(64) },
    maintenanceConfiguration: { scope: "a".repeat(64) },
    directoryRuntimeBinding: "{}",
    allowedOrigins: ["https://telegram.fixture.test"],
    secretBindings: [],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/etc/tls/k", certificateFile: "/etc/tls/c" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/etc/probe.json",
    readbackKeyFile: "/etc/readback.key",
  };

  // Disabled opt-out leaves graph completely unchanged.
  const disabledResult = applyWeb2TelegramToGraph(baseGraph, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: false,
  });
  assert.equal(disabledResult.telegramEnabled, false);
  assert.equal(disabledResult.communitySpeech, false);
  assert.equal(disabledResult.graph.stateRoots.telegram, undefined);
  assert.equal(disabledResult.graph.requiredRoles.includes("telegram"), false);
  assert.equal(disabledResult.graph.secretBindings.length, 0);
  assert.equal(web2TelegramUsesSpeechService(disabledResult.graph), false);

  // Embedded raw secrets or unknown fields in policy fail closed.
  assert.throws(
    () =>
      validateWeb2TelegramPolicy({
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        stateRoot: tgRoot,
        botId: BOT_ID,
        generation: 1,
        botTokenFile: tokenFile,
        webhookSecretFile: secretFile,
        botToken: BOT_TOKEN,
      } as unknown as Web2TelegramPolicySelection),
    /web2_telegram_policy_unknown_field|web2_telegram_policy_secret_literal_refused/,
  );

  // apiOrigin not in allowedOrigins fails closed.
  assert.throws(
    () =>
      applyWeb2TelegramToGraph(baseGraph, {
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        stateRoot: tgRoot,
        botId: BOT_ID,
        generation: 1,
        botTokenFile: tokenFile,
        webhookSecretFile: secretFile,
        apiOrigin: "https://other.fixture.test",
      }),
    /web2_telegram_api_origin_not_allowed/,
  );

  // referenceAudioFile without selectedPostFile fails closed.
  assert.throws(
    () =>
      validateWeb2TelegramPolicy({
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        stateRoot: tgRoot,
        botId: BOT_ID,
        generation: 1,
        botTokenFile: tokenFile,
        webhookSecretFile: secretFile,
        referenceAudioFile: join(dir, "ref.json"),
      }),
    /web2_telegram_reference_requires_selected_post/,
  );

  // Enabled policy wires stateRoots.telegram, secretBindings (never literals), and host speech service mode by default.
  const enabledResult = applyWeb2TelegramToGraph(baseGraph, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    stateRoot: tgRoot,
    botId: BOT_ID,
    generation: 1,
    botTokenFile: tokenFile,
    webhookSecretFile: secretFile,
    apiOrigin: "https://telegram.fixture.test",
  });
  assert.equal(enabledResult.telegramEnabled, true);
  assert.equal(enabledResult.communitySpeech, true);
  assert.equal(enabledResult.graph.stateRoots.telegram, tgRoot);
  assert.ok(enabledResult.graph.requiredRoles.includes("telegram"));
  assert.equal(web2TelegramUsesSpeechService(enabledResult.graph), true);
  assert.equal(
    JSON.stringify(enabledResult.graph).includes(BOT_TOKEN),
    false,
    "bot token literal must never appear in bound graph",
  );
  assert.equal(
    JSON.stringify(enabledResult.graph).includes(WEBHOOK_SECRET),
    false,
    "webhook secret literal must never appear in bound graph",
  );
  await verifyWeb2TelegramSecretCustody(enabledResult.graph);

  // Secret custody refuses loose permissions (0644), symlinks, and token/botId mismatch without leaking secret bytes.
  await chmod(tokenFile, 0o644);
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(enabledResult.graph),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes(BOT_TOKEN), false);
      return /backend_private_file_required/.test(msg);
    },
  );
  await chmod(tokenFile, 0o600);

  const linkPath = join(dir, "token.link");
  await symlink(tokenFile, linkPath);
  const symGraph = applyWeb2TelegramToGraph(baseGraph, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    stateRoot: tgRoot,
    botId: BOT_ID,
    generation: 1,
    botTokenFile: linkPath,
    webhookSecretFile: secretFile,
    apiOrigin: "https://telegram.fixture.test",
  }).graph;
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(symGraph),
    /backend_file_not_canonical|backend_private_file_required/,
  );

  await writeFile(tokenFile, "9999999999:WrongBotPrefix_0123456789abcdef\n", {
    mode: 0o600,
  });
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(enabledResult.graph),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes("WrongBotPrefix"), false);
      return /web2_telegram_bot_token_invalid/.test(msg);
    },
  );

  // Unconfigured (omitted) Telegram policy leaves graph unchanged.
  const omittedResult = applyWeb2TelegramToGraph(baseGraph, undefined);
  assert.equal(omittedResult.telegramEnabled, false);
  assert.equal(omittedResult.communitySpeech, false);
  assert.equal(omittedResult.graph.stateRoots.telegram, undefined);

  // Smuggling Telegram roots or bindings directly in policy.graph fails closed.
  assert.throws(
    () =>
      applyWeb2TelegramToGraph(
        {
          ...baseGraph,
          stateRoots: { ...baseGraph.stateRoots, telegram: tgRoot },
        },
        undefined,
      ),
    /web2_telegram_direct_graph_binding_refused/,
  );
  assert.throws(
    () =>
      applyWeb2TelegramToGraph(
        {
          ...baseGraph,
          applicationBindings: [
            ...baseGraph.applicationBindings,
            { name: "TELEGRAM_BOT_ID", text: BOT_ID },
          ],
        },
        undefined,
      ),
    /web2_telegram_direct_graph_binding_refused/,
  );

  // Direct-endpoint speech mode checks allowedOrigins and keeps communitySpeech=false.
  const speechKeyFile = join(dir, "speech.key");
  await writeFile(tokenFile, `${BOT_TOKEN}\n`, { mode: 0o600 });
  await writeFile(speechKeyFile, `${SIM_SPEECH_API_KEY}\n`, { mode: 0o600 });
  assert.throws(
    () =>
      applyWeb2TelegramToGraph(baseGraph, {
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        stateRoot: tgRoot,
        botId: BOT_ID,
        generation: 1,
        botTokenFile: tokenFile,
        webhookSecretFile: secretFile,
        apiOrigin: "https://telegram.fixture.test",
        speech: {
          mode: "direct-endpoint",
          apiKeyFile: speechKeyFile,
          endpoint: "https://speech.fixture.test/v1/speech-to-text",
        },
      }),
    /web2_telegram_speech_origin_not_allowed/,
  );
  const directSpeechResult = applyWeb2TelegramToGraph(
    {
      ...baseGraph,
      allowedOrigins: [
        ...baseGraph.allowedOrigins,
        "https://speech.fixture.test",
      ],
    },
    {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      stateRoot: tgRoot,
      botId: BOT_ID,
      generation: 1,
      botTokenFile: tokenFile,
      webhookSecretFile: secretFile,
      apiOrigin: "https://telegram.fixture.test",
      speech: {
        mode: "direct-endpoint",
        apiKeyFile: speechKeyFile,
        endpoint: "https://speech.fixture.test/v1/speech-to-text",
      },
    },
  );
  assert.equal(directSpeechResult.telegramEnabled, true);
  assert.equal(directSpeechResult.communitySpeech, false);
  assert.equal(web2TelegramUsesSpeechService(directSpeechResult.graph), false);
  await verifyWeb2TelegramSecretCustody(directSpeechResult.graph);

  // Private-practice + Telegram direct-endpoint must fail closed so ElevenLabs keys stay in the host speech vault.
  assert.throws(
    () =>
      applyWeb2TelegramToGraph(
        {
          ...baseGraph,
          allowedOrigins: [
            ...baseGraph.allowedOrigins,
            "https://speech.fixture.test",
          ],
          applicationBindings: [
            ...baseGraph.applicationBindings,
            {
              name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
              text: JSON.stringify({ schema: "pirate.community-private-practice-profile/1" }),
            },
          ],
        },
        {
          schema: "pirate.web2-telegram-policy/1",
          enabled: true,
          stateRoot: tgRoot,
          botId: BOT_ID,
          generation: 1,
          botTokenFile: tokenFile,
          webhookSecretFile: secretFile,
          apiOrigin: "https://telegram.fixture.test",
          speech: {
            mode: "direct-endpoint",
            apiKeyFile: speechKeyFile,
            endpoint: "https://speech.fixture.test/v1/speech-to-text",
          },
        },
      ),
    /elevenlabs_key_must_stay_in_host_speech_vault/,
  );
  await assert.rejects(
    () =>
      verifyWeb2TelegramSecretCustody({
        ...directSpeechResult.graph,
        applicationBindings: [
          ...directSpeechResult.graph.applicationBindings,
          {
            name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
            text: JSON.stringify({ schema: "pirate.community-private-practice-profile/1" }),
          },
        ],
      }),
    /elevenlabs_key_must_stay_in_host_speech_vault/,
  );

  // Truncated bot token (< botId.length + 22) fails closed at startup custody without exposing token bytes.
  await writeFile(tokenFile, `${BOT_ID}:short_token\n`, { mode: 0o600 });
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(enabledResult.graph),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes("short_token"), false);
      return /web2_telegram_bot_token_invalid/.test(msg);
    },
  );
  await writeFile(tokenFile, `${BOT_TOKEN}\n`, { mode: 0o600 });

  // buildCompleteLinuxArtifacts refuses telegram:true without Web2 profile.
  await assert.rejects(
    () =>
      buildCompleteLinuxArtifacts({
        telegram: true,
      } as Parameters<typeof buildCompleteLinuxArtifacts>[0]),
    /web2_telegram_requires_web2_profile/,
  );
});

test(
  "packaged Linux Web2 release builder and normal full-launch.mjs launcher qualify opt-in signup-free Telegram with host speech vault, cold restart redelivery, secret custody refusal, and disabled opt-out",
  { timeout: 240_000 },
  async (t) => {
    const cleanups: Array<() => Promise<void>> = [];
    t.after(async () => {
      for (const fn of cleanups.reverse()) {
        await fn().catch(() => {});
      }
    });

    const canonicalSourceRoot = await realpath(WORKSPACE_ROOT);
    const repoReq = createRequire(join(canonicalSourceRoot, "package.json"));
    const workerdPath = await realpath(
      repoReq.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
    );
    const workerdSchemaPath = await realpath(
      repoReq.resolve("workerd/workerd.capnp"),
    );
    const esbuildCLIPath = await realpath(
      repoReq.resolve("esbuild/bin/esbuild"),
    );
    const esbuildNativePath = await realpath(
      repoReq.resolve("@esbuild/linux-x64/bin/esbuild"),
    );
    const mfPkgPath = await realpath(repoReq.resolve("miniflare/package.json"));
    const mfWorkersDir = join(dirname(mfPkgPath), "dist/src/workers");
    const nodeExecPath = await realpath(process.execPath);

    // All scratch lives under TMPDIR (codedrive); runtime sockets live under /run.
    const sandbox = await mkdtemp(join(tmpdir(), "pw2-tgl-"));
    await chmod(sandbox, 0o700);
    cleanups.push(async () => {
      await restoreWritableDir(sandbox);
      await rm(sandbox, { recursive: true, force: true });
    });

    const tsxPkgPath = join(sandbox, "tsx-package.json");
    const tsxLoaderPath = join(sandbox, "tsx-loader.mjs");
    await writeFile(
      tsxPkgPath,
      JSON.stringify({ name: "tsx", version: "4.20.6" }) + "\n",
    );
    await writeFile(tsxLoaderPath, "export {};\n");

    const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
      ? process.env.PIRATE_TEST_RUN_PARENT
      : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
        ? process.env.XDG_RUNTIME_DIR
        : `/run/user/${process.getuid!()}`;
    const privateRuntimeDirectory = await mkdtemp(join(runParent, "pw2-tgl-"));
    await chmod(privateRuntimeDirectory, 0o700);
    cleanups.push(() =>
      rm(privateRuntimeDirectory, { recursive: true, force: true }),
    );

    const hasAmbientAncestor = async (dir: string) => {
      for (let parent = await realpath(dir); ; parent = dirname(parent)) {
        for (const name of [".git", "node_modules"]) {
          try {
            await lstat(join(parent, name));
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        if (dirname(parent) === parent) return false;
      }
    };
    let releaseRoot = join(sandbox, "release");
    if (await hasAmbientAncestor(sandbox)) {
      const releaseParent = await mkdtemp(join(runParent, "pw2-tgl-rel-"));
      await chmod(releaseParent, 0o700);
      cleanups.push(async () => {
        await restoreWritableDir(releaseParent);
        await rm(releaseParent, { recursive: true, force: true });
      });
      releaseRoot = join(releaseParent, "release");
    }
    const rawOutputDir = join(sandbox, "raw");
    const leaseDir = join(sandbox, "lease");
    const stateBase = join(sandbox, "state");
    const planDir = join(stateBase, "configuration");
    const disabledStateBase = join(sandbox, "disabled-state");
    const disabledPlanDir = join(disabledStateBase, "configuration");
    const wizardDir = join(sandbox, "wizard-state");
    const wizardDistDir = join(sandbox, "wizard-dist");
    const assetFixtureDir = join(sandbox, "assets-src");
    const secretsDir = join(sandbox, "sec");
    const tlsDir = join(sandbox, "tls");
    const maintenanceDir = join(sandbox, "maint");
    const dockerConfigDir = join(sandbox, "docker-cfg");
    const resourcesDir = join(sandbox, "resources");
    const keyAgentDir = join(sandbox, "key-agent");
    const dirs = {
      database: join(stateBase, "database"),
      objects: join(stateBase, "objects"),
      jobs: join(stateBase, "jobs"),
      scheduler: join(stateBase, "scheduler"),
      readiness: join(stateBase, "readiness"),
      telegram: join(stateBase, "telegram"),
    };
    const disabledDirs = {
      database: join(disabledStateBase, "database"),
      objects: join(disabledStateBase, "objects"),
      jobs: join(disabledStateBase, "jobs"),
      scheduler: join(disabledStateBase, "scheduler"),
      readiness: join(disabledStateBase, "readiness"),
    };
    for (const d of [
      rawOutputDir,
      leaseDir,
      stateBase,
      planDir,
      disabledStateBase,
      disabledPlanDir,
      wizardDir,
      wizardDistDir,
      assetFixtureDir,
      secretsDir,
      tlsDir,
      maintenanceDir,
      dockerConfigDir,
      resourcesDir,
      keyAgentDir,
      ...Object.values(dirs),
      ...Object.values(disabledDirs),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }

    // 1. Register Web2 community on local Anvil + Directory V3 via hostedFixture.
    const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
    cleanups.push(() => hosted.close());
    hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

    const originHost = "telegram-launcher.example";
    const origin = `https://${originHost}`;
    const recognitionSigner = privateKeyToAccount(`0x${"67".repeat(32)}`);
    const recognitionPublicProfile = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: hashText("tg-launcher-recognition-ns") as Hex,
      origin: "https://recognition.tg-launcher.example",
      signer: recognitionSigner.address.toLowerCase() as Address,
      providerBindingSha256: hashText("tg-launcher-provider") as Hex,
    };
    const recognitionProfile = {
      ...recognitionPublicProfile,
      sha256: hashJson(recognitionPublicProfile) as Hex,
    };
    const input = await hosted.permissionless();
    input.config.app.origin = origin;
    input.config.feed.endpoint = origin + "/api/feed";
    input.config.policies.admission = {
      version: CATALOG_OWNER_POLICY_VERSION,
      sha256: CATALOG_OWNER_POLICY_HASH,
    };
    input.config.policies.recognition = recognitionProfile;
    const configurationBytes = new TextEncoder().encode(canonical(input.config));
    const configurationPin = await preparePin(
      configurationBytes,
      "application/json",
    );
    hosted.pins.set(configurationPin.uri, configurationBytes);
    input.body.config = input.config;
    input.body.uri = configurationPin.uri;
    const prepared = await hosted.prepare(input);
    const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
    assert.equal(redeemed.status, 200);
    await hosted.mine();
    const registrationTxHash = (
      redeemed.body as {
        operations: Array<{ kind: string; transactionHash?: Hex }>;
      }
    ).operations.find((op) => op.kind === "registration")?.transactionHash;
    assert(registrationTxHash);
    const regReceipt = await hosted.client.getTransactionReceipt({
      hash: registrationTxHash,
    });

    const communityId = input.config.communityId;
    const installationId = input.config.installationId;
    const durableScope = shaHex("scope:" + installationId);

    // 2. Simulated Telegram + RPC + IPFS HTTP server + simulated ElevenLabs host speech vault transport.
    const { peer: fixturePeer, cleanup: cleanupFixturePeer } =
      await ensureRfc1918Peer();
    cleanups.push(cleanupFixturePeer);

    const telegramEvents: Array<{
      botToken?: string;
      method: string;
      chatId?: string;
      text?: string;
      caption?: string;
      messageId?: number;
      targetMessageId?: number;
      replyMarkup?: unknown;
      voiceMagic?: string;
    }> = [];
    let nextTgMessageId = 700;
    let speechVaultCalls = 0;
    let speechVaultSawApiKey = 0;
    const voiceTranscripts = new Map<string, string>();
    const voiceBlobs = new Map<string, Uint8Array<ArrayBuffer>>();
    const hostedUrl = new URL(hosted.proxyUrl);

    const fixturePort = await reservePort(fixturePeer);
    const fixtureServer = createHttpServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${fixturePeer}:${fixturePort}`);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyBuf = Buffer.concat(chunks);

        if (url.pathname.startsWith("/fixture/telegram/file/bot")) {
          const filePath = url.pathname.split("/").at(-1)!;
          const blob = voiceBlobs.get(filePath);
          if (!blob) {
            res.writeHead(404);
            res.end("not_found");
            return;
          }
          res.writeHead(200, {
            "content-type": "audio/ogg",
            "content-length": String(blob.byteLength),
          });
          res.end(blob);
          return;
        }

        if (url.pathname.startsWith("/fixture/telegram/bot")) {
          const rest = url.pathname.slice("/fixture/telegram/bot".length);
          const slash = rest.indexOf("/");
          const botTokenUsed = slash >= 0 ? rest.slice(0, slash) : "";
          const method = url.pathname.split("/").at(-1)!;
          const contentType = req.headers["content-type"] ?? "";
          if (method === "getFile") {
            const parsed = JSON.parse(bodyBuf.toString("utf8")) as {
              file_id: string;
            };
            const blob = voiceBlobs.get(parsed.file_id);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                result: {
                  file_path: parsed.file_id,
                  file_size: blob?.byteLength ?? 0,
                  file_unique_id: `uniq-${parsed.file_id}`,
                },
              }),
            );
            return;
          }
          if (method === "sendVoice") {
            const formReq = new Request("http://local/upload", {
              method: "POST",
              headers: { "content-type": contentType },
              body: bodyBuf,
            });
            const form = await formReq.formData();
            const voiceFile = form.get("voice") as File | null;
            const voiceArr = voiceFile
              ? new Uint8Array(await voiceFile.arrayBuffer())
              : new Uint8Array();
            const msgId = ++nextTgMessageId;
            telegramEvents.push({
              botToken: botTokenUsed,
              method,
              chatId: String(form.get("chat_id") ?? ""),
              caption: form.get("caption")
                ? String(form.get("caption"))
                : undefined,
              replyMarkup: form.get("reply_markup")
                ? JSON.parse(String(form.get("reply_markup")))
                : undefined,
              messageId: msgId,
              voiceMagic: new TextDecoder().decode(voiceArr.subarray(0, 4)),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: { message_id: msgId } }));
            return;
          }
          const parsed = JSON.parse(bodyBuf.toString("utf8")) as Record<
            string,
            unknown
          >;
          if (method === "pinChatMessage") {
            telegramEvents.push({
              botToken: botTokenUsed,
              method,
              chatId: String(parsed.chat_id),
              targetMessageId: Number(parsed.message_id),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: true }));
            return;
          }
          const msgId =
            method === "editMessageText"
              ? Number(parsed.message_id)
              : ++nextTgMessageId;
          telegramEvents.push({
            botToken: botTokenUsed,
            method,
            chatId: String(parsed.chat_id),
            text: typeof parsed.text === "string" ? parsed.text : undefined,
            replyMarkup: parsed.reply_markup,
            messageId: msgId,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { message_id: msgId } }));
          return;
        }

        if (url.pathname.startsWith("/fixture/ipfs/ipfs/")) {
          const cid = url.pathname.slice("/fixture/ipfs/ipfs/".length);
          const pinned = hosted.pins.get(`ipfs://${cid}`);
          if (!pinned) {
            res.writeHead(404);
            res.end("not_found");
            return;
          }
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(pinned.byteLength),
          });
          res.end(pinned);
          return;
        }

        const stripped =
          url.pathname.replace(/^\/fixture\/rpc/, "") + url.search;
        const fwd = httpRequest(
          {
            hostname: hostedUrl.hostname,
            port: Number(hostedUrl.port),
            path: stripped || "/",
            method: req.method,
            headers: { ...req.headers, host: hostedUrl.host },
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        fwd.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502);
          res.end(String(err));
        });
        fwd.end(bodyBuf);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      }
    });
    await new Promise<void>((resolve, reject) => {
      fixtureServer.once("error", reject);
      fixtureServer.listen(fixturePort, fixturePeer, () => resolve());
    });
    cleanups.push(
      () => new Promise<void>((resolve) => fixtureServer.close(() => resolve())),
    );

    // 3. Build a REAL sealed Linux Web2 release via buildCompleteLinuxArtifacts({ profile: "web2-first-song/1", telegram: true }).
    await writeFile(
      join(assetFixtureDir, "index.html"),
      "<!doctype html><html><body>Telegram Launcher Release</body></html>\n",
    );
    await writeFile(
      join(wizardDistDir, "index.html"),
      "<!doctype html><html><body>Wizard</body></html>\n",
    );
    const stubBackendPath = join(sandbox, "stub-backend.ts");
    await writeFile(stubBackendPath, "export const backendReady = true;\n");

    const migrationDir = join(
      canonicalSourceRoot,
      "apps/community-wizard/infra/migrations",
    );
    const baseMigrations = [
      "0001_setup.sql",
      "0002_first_song.sql",
      "0003_publication_journal.sql",
      "0004_creator_connection.sql",
      "0005_input_capabilities.sql",
      "0006_song_stems.sql",
      "0007_owner_curated.sql",
      "0008_karaoke.sql",
      "0009_study.sql",
      "0010_study_retention.sql",
      "0011_manual_rewards.sql",
      "0012_owner_budget_windows.sql",
      "0013_learning_authorization.sql",
      "0014_reward_closure_snapshots.sql",
      "0015_community_media.sql",
      "0016_dance.sql",
      "0017_dance_canonical_controls.sql",
      "0018_learning_authority.sql",
      "0019_community_profiles.sql",
    ];
    const split = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(canonicalSourceRoot, "deploy/linux/split-migrations.py"),
      migrationDir,
      JSON.stringify(baseMigrations),
    ]);
    const migrations = JSON.parse(split.stdout) as Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    const overlayNames = [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ];
    const overlaySplit = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(canonicalSourceRoot, "deploy/linux/split-migrations.py"),
      canonicalSourceRoot,
      JSON.stringify(overlayNames),
      "web2-first-song/1",
    ]);
    const web2Schema: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: JSON.parse(overlaySplit.stdout) as Web2SchemaPlan["overlays"],
    };

    const selfPid = await processIdentity(process.pid);
    assert(selfPid);
    const lease = await acquireOperation(
      leaseDir,
      "tg-launcher-qual-1",
      installationId,
      { test: "linux-web2-telegram-launcher" },
      selfPid.pidNamespace,
    );

    const pins = JSON.parse(
      await readFile(
        join(canonicalSourceRoot, "deploy/linux/backend-pins.json"),
        "utf8",
      ),
    ) as {
      backendLicenseSha256: string;
      workerdLicenseSha256: string;
    };
    const requiredBackendSources = [
      "deploy/linux/local-install-main.ts",
      "deploy/linux/web2-local-installation.ts",
      "deploy/linux/web2-launch.ts",
      "deploy/linux/local-installation.ts",
      "deploy/linux/web2-service.ts",
      "deploy/linux/web2-runtime-binding.ts",
      "deploy/linux/web2-telegram-release.ts",
      "packages/community/web2-native-business-binding.ts",
    ];
    const backendModules = [
      ...(await Promise.all(
        requiredBackendSources.map(async (rel) => {
          const source = await realpath(join(canonicalSourceRoot, rel));
          return {
            source,
            output: `source/${rel}`,
            sha256: await shaFile(source),
          };
        }),
      )),
      {
        source: stubBackendPath,
        output: "source/backend.ts",
        sha256: await shaFile(stubBackendPath),
      },
    ];
    const nativeModuleSpecs = [
      ["d1/database.worker.js", "database.worker.js"],
      ["r2/bucket.worker.js", "bucket.worker.js"],
      ["shared/object-entry.worker.js", "object-entry.worker.js"],
      ["shared/index.worker.js", "shared.worker.js"],
      ["shared/zod.worker.js", "zod.worker.js"],
    ] as const;
    const nativeModules = await Promise.all(
      nativeModuleSpecs.map(async ([rel, output]) => {
        const path = await realpath(join(mfWorkersDir, rel));
        return { path, output, sha256: await shaFile(path) };
      }),
    );

    const builtComplete = await buildCompleteLinuxArtifacts({
      profile: "web2-first-song/1",
      telegram: true,
      sourceRoot: canonicalSourceRoot,
      assetDirectory: assetFixtureDir,
      output: releaseRoot,
      rawOutputDirectory: rawOutputDir,
      lease,
      migrations: {
        rewards: true,
        ownerPublishing: true,
        v4: true,
        rewardClosure: true,
        media: true,
        dance: true,
      },
      node: nodeExecPath,
      nodeSha256: await shaFile(nodeExecPath),
      esbuildCLI: esbuildCLIPath,
      esbuildCLISha256: await shaFile(esbuildCLIPath),
      esbuildNative: esbuildNativePath,
      esbuildNativeSha256: await shaFile(esbuildNativePath),
      signal: AbortSignal.timeout(120_000),
      environment: {
        HOME: process.env.HOME,
        PATH: "/usr/bin:/bin",
        TZ: "UTC",
        TMPDIR: tmpdir(),
      },
      backendModules,
      toolchainModules: [
        {
          source: tsxPkgPath,
          output: "toolchain/node_modules/tsx/package.json",
          sha256: await shaFile(tsxPkgPath),
        },
        {
          source: tsxLoaderPath,
          output: "toolchain/node_modules/tsx/dist/loader.mjs",
          sha256: await shaFile(tsxLoaderPath),
        },
      ],
      wizardFiles: [
        {
          source: join(wizardDistDir, "index.html"),
          path: "index.html",
          sha256: await shaFile(join(wizardDistDir, "index.html")),
        },
      ],
      actorModules: [],
      migrationPlan: migrations,
      web2Schema,
      native: { path: workerdPath, sha256: await shaFile(workerdPath) },
      schema: {
        path: workerdSchemaPath,
        sha256: await shaFile(workerdSchemaPath),
      },
      licenses: [
        {
          path: join(canonicalSourceRoot, "deploy/linux/UPSTREAM-LICENSE-MIT"),
          output: "licenses/UPSTREAM-LICENSE-MIT",
          sha256: pins.backendLicenseSha256,
        },
        {
          path: join(canonicalSourceRoot, "deploy/linux/WORKERD-LICENSE"),
          output: "licenses/WORKERD-LICENSE",
          sha256: pins.workerdLicenseSha256,
        },
      ],
      nativeModules,
    });
    assert.ok(Object.hasOwn(builtComplete.files, "application.mjs"));
    assert.ok(Object.hasOwn(builtComplete.files, "full-launch.mjs"));
    assert.ok(
      Object.hasOwn(builtComplete.files, "source/deploy/linux/web2-telegram-release.ts"),
    );

    // 4. Generate disposable TLS cert, private secret files (0600), and signed bootstrap release.
    const tlsKeyFile = join(tlsDir, "server.key");
    const tlsCertFile = join(tlsDir, "server.crt");
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      tlsKeyFile,
      "-out",
      tlsCertFile,
      "-days",
      "1",
      "-subj",
      `/CN=${originHost}`,
      "-addext",
      `subjectAltName=DNS:${originHost},IP:127.0.0.1`,
    ]);
    const tlsCa = await readFile(tlsCertFile);

    // Place readbackKeyFile under /run so community-speech.sock stays well under the 108-byte AF_UNIX limit.
    const readbackKeyFile = join(privateRuntimeDirectory, "readback.key");
    const botTokenFile = join(secretsDir, "telegram-bot.token");
    const webhookSecretFile = join(secretsDir, "telegram-webhook.secret");
    const publisherKeyFile = join(secretsDir, "publisher.key");
    const probePlanFile = join(secretsDir, "probe-plan.json");
    await writeFile(readbackKeyFile, shaHex("readback-key"), { mode: 0o600 });
    await writeFile(botTokenFile, `${BOT_TOKEN}\n`, { mode: 0o600 });
    await writeFile(webhookSecretFile, `${WEBHOOK_SECRET}\n`, { mode: 0o600 });
    await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
      mode: 0o600,
    });
    await writeFile(probePlanFile, JSON.stringify({ probes: [] }), {
      mode: 0o600,
    });

    const { publicKey: releasePub, privateKey: releasePriv } =
      generateKeyPairSync("ed25519");
    const releaseTrust: TrustAnchor = {
      keyId: shaHex(releasePub.export({ format: "der", type: "spki" })),
      spki: releasePub
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    };
    const releasePkcs8 = releasePriv.export({ format: "der", type: "pkcs8" });
    const bootstrapBody: Web2BootstrapRelease = {
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: releaseRoot,
      sourceRoot: join(releaseRoot, "source"),
      execution: builtComplete.execution,
      files: builtComplete.files,
      sourceHashes: builtComplete.sourceHashes,
      artifactDigest: "0x" + canonicalDigest(builtComplete.files),
      sourceDigest: "0x" + canonicalDigest(builtComplete.sourceHashes),
      imageId: "sha256:" + "c".repeat(64),
    };
    const signedBootstrap = signRecord(bootstrapBody, releaseTrust, releasePkcs8);

    // Fake Docker binary for createWeb2RuntimeBinder host inspection.
    const daemonId = "offline-tg-launcher-daemon";
    const dockerSocketPath = join(privateRuntimeDirectory, "docker.sock");
    const dockerSocketServer = createNetServer();
    await new Promise<void>((resolve, reject) => {
      dockerSocketServer.once("error", reject);
      dockerSocketServer.listen(dockerSocketPath, () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) =>
          dockerSocketServer.close(() => resolve()),
        ),
    );
    const fakeDockerPath = join(sandbox, "fake-docker.mjs");
    await writeFile(
      fakeDockerPath,
      `#!${process.execPath}
import { hostname } from "node:os";
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: ${JSON.stringify(daemonId)},
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  process.stdout.write("");
} else {
  process.exit(1);
}
`,
      { mode: 0o700 },
    );
    const fakeDockerResolved = await realpath(fakeDockerPath);
    const fakeDockerSha256 = await shaFile(fakeDockerResolved);
    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId,
      stateRoot: stateBase,
    });

    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("tg-launcher-plan").slice(2),
      postingPeriod: "tg-launcher-period",
      rpcUrl: "https://rpc.fixture.test",
      ipfsGateways: ["https://ipfs.fixture.test"],
      managedOrigin: "https://managed.fixture.test",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "3600" },
    };
    const draft: LinuxWeb2Draft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: input.config,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: prepared.e.id,
        communityId,
        installationId,
        profile: deployment.directoryProfile,
        configurationUri: input.body.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: registrationTxHash,
            receipt: {
              transactionHash: regReceipt.transactionHash,
              blockNumber: String(regReceipt.blockNumber),
              blockHash: regReceipt.blockHash,
              status: regReceipt.status,
            },
          },
        ],
      },
      authorization: {
        enrollment: enrollmentDocument(prepared.e),
        controllerSignature: prepared.auth.controllerSignature,
      },
    });

    const fixtureRoutes = [
      {
        origin: "https://rpc.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/rpc`,
      },
      {
        origin: "https://ipfs.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/ipfs`,
      },
      {
        origin: "https://telegram.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/telegram`,
      },
    ];
    const fixtureFetch: typeof fetch = (reqInput, init) => {
      const req = new Request(reqInput, init);
      const u = new URL(req.url);
      const route = fixtureRoutes.find((r) => r.origin === u.origin);
      assert.ok(route, `unexpected fixture fetch origin: ${u.origin}`);
      return fetch(new Request(route.upstream + u.pathname + u.search, req), {
        redirect: "manual",
      });
    };
    const binderClient = createPublicClient({
      chain: { ...foundry, id: 6343 },
      transport: http(deployment.rpcUrl, { retryCount: 0, fetchFn: fixtureFetch }),
      cacheTime: 0,
    });
    const {
      communityId: _cid,
      communityKey: _ckey,
      installationId: _iid,
      ...directoryDeployment
    } = deployment.directoryProfile;
    const binderChain = {
      client: binderClient,
      send: communityIpfsTransport(deployment, fixtureFetch),
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: 3600n,
      deployment: directoryDeployment,
      registrar: hosted.policy.registrar,
      registrarRevision: BigInt(hosted.policy.registrarRevision),
    };

    const listenPort = await reservePort("127.0.0.1");
    const dummyDigest = "e".repeat(64);
    const makeBindingPolicy = async (
      bindingDir: string,
      admissionFile: string,
      telegram?: Web2TelegramPolicySelection,
      stateDirs: {
        database: string;
        objects: string;
        jobs: string;
        scheduler: string;
        readiness: string;
      } = dirs,
    ): Promise<Web2RuntimeBindingPolicy> => ({
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      installationId,
      generation: 1,
      issuedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 86_400_000,
      origin,
      hostFingerprint,
      graph: {
        installationId,
        durableScope,
        releaseRoot,
        schemaPath: join(releaseRoot, "workerd.capnp"),
        stateRoots: {
          configuration: bindingDir,
          database: stateDirs.database,
          objects: stateDirs.objects,
          jobs: stateDirs.jobs,
          scheduler: stateDirs.scheduler,
          readiness: stateDirs.readiness,
        },
        socket: join(privateRuntimeDirectory, "control.sock"),
        applicationBindings: [
          { name: "APPLICATION_PROFILE_HASH", text: "0x" + "1".repeat(64) },
        ],
        actors: [],
        requiredRoles: [
          "application",
          "database",
          "objects",
          "jobs",
          "scheduler",
          "assets",
        ],
        queueConfiguration: {
          version: 1,
          scope: durableScope,
          name: "community-jobs",
          batchSize: 1,
          maxAttempts: 3,
          leaseMs: 30_000,
          retryDelaySeconds: 5,
          defaultDelaySeconds: 0,
          maxEntries: 1000,
          maxBytes: 1_048_576,
        },
        maintenanceConfiguration: {
          version: 1,
          scope: durableScope,
          name: "community-maintenance",
          intervalSeconds: 60,
          retryDelaySeconds: 15,
          leaseMs: 30_000,
        },
        allowedOrigins: [
          origin,
          "https://rpc.fixture.test",
          "https://ipfs.fixture.test",
          "https://telegram.fixture.test",
        ],
        secretBindings: [
          { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
        ],
        listenAddress: `127.0.0.1:${listenPort}`,
        tls: { keyFile: tlsKeyFile, certificateFile: tlsCertFile },
        migrationPlanFile: join(releaseRoot, "migration-plan.json"),
        probePlanFile,
        readbackKeyFile,
        fixtureTransport: {
          schema: "pirate.linux-local-fixture-transport/1",
          peer: fixturePeer,
          routes: fixtureRoutes,
        },
      },
      ...(telegram ? { telegram } : {}),
      target: {
        installationId,
        daemonId,
        docker: fakeDockerResolved,
        dockerSha256: fakeDockerSha256,
        socket: await realpath(dockerSocketPath),
        dockerConfig: dockerConfigDir,
        stateRoot: stateBase,
        maintenanceDirectory: maintenanceDir,
        resourceDirectory: resourcesDir,
        outputDirectory: rawOutputDir,
        cwd: sandbox,
        environment: { HOME: process.env.HOME },
        hostWriters: [],
        allowedReadOnlyRoots: [releaseRoot],
        allowedWritableRoots: [stateBase, bindingDir],
        containers: [
          {
            key: "community",
            name: "pirate-web2-community",
            imageId: bootstrapBody.imageId,
            configurationDigest: dummyDigest,
            ingress: true,
            user: "1000:1000",
            argv: [
              process.execPath,
              join(releaseRoot, "full-launch.mjs"),
              join(bindingDir, "web2-launch.json"),
            ],
            roles: [
              "application",
              "database",
              "objects",
              "jobs",
              "scheduler",
              "assets",
            ],
            network: "pirate-offline",
            mounts: [
              { source: releaseRoot, target: "/opt/pirate/release", readOnly: true },
              { source: stateBase, target: "/var/lib/pirate", readOnly: false },
            ],
            ports: [{ ip: "127.0.0.1", host: listenPort, container: listenPort }],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: `https://127.0.0.1:${listenPort}`,
        upstreamServerName: originHost,
        upstreamCaFile: tlsCertFile,
        upstreamCaSha256: await shaFile(tlsCertFile),
        executable: "/usr/bin/caddy",
        executableSha256: dummyDigest,
        configurationFile: join(sandbox, "Caddyfile"),
        dataDirectory: join(sandbox, "caddy"),
        httpPort: 80,
        httpsPort: 443,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: admissionFile,
      bindingDirectory: bindingDir,
      nativeRuntimeDirectory: privateRuntimeDirectory,
    });

    const bindAndWriteLaunchConfig = async (
      bindingDir: string,
      telegram?: Web2TelegramPolicySelection,
      stateDirs?: {
        database: string;
        objects: string;
        jobs: string;
        scheduler: string;
        readiness: string;
      },
    ) => {
      const admissionFile = join(bindingDir, "web2-host-admission.json");
      const policy = await makeBindingPolicy(
        bindingDir,
        admissionFile,
        telegram,
        stateDirs,
      );
      const signedPolicy = signRecord(policy, releaseTrust, releasePkcs8);
      const binder = await createWeb2RuntimeBinder(
        {
          bootstrap: signedBootstrap,
          trust: releaseTrust,
          policy: signedPolicy,
          lease,
          chain: binderChain,
          now: () => Date.now(),
          signRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signApplicationRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signAdmission: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signProfile: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
        },
        wizardDir,
      );
      const hostInputs = await binder.bind(draft);
      const targetDigest = web2TargetDigest(
        policy.target,
        policy.ingress,
        policy.nativeRuntimeDirectory,
      );
      const installPlan: Web2InstallPlan = {
        schema: "pirate.linux-web2-install-plan/1",
        installationId,
        planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
        generation: 1,
        durableScope,
        hostFingerprint,
        releaseArtifactDigest: hostInputs.release.body.artifactDigest,
        releaseSourceDigest: hostInputs.release.body.sourceDigest,
        targetDigest,
        draft,
        enrollment: {
          schema: "pirate.linux-web2-enrollment-evidence/1",
          transactionHash: registrationTxHash,
          registrationBlock: String(regReceipt.blockNumber),
          registrationBlockHash: regReceipt.blockHash,
          safeBlock: String(regReceipt.blockNumber),
          safeBlockHash: regReceipt.blockHash,
          observedAt: String(hosted.state.clock),
          configurationRevision: input.config.configurationRevision,
          configurationSha256: hashText(canonical(draft.configuration)),
        },
        registrationAuthority: {
          registrar: hosted.policy.registrar,
          registrarRevision: String(hosted.policy.registrarRevision),
          maxSafeBlockAgeSeconds: "3600",
        },
      };
      const signedOriginal = signRecord(installPlan, releaseTrust, releasePkcs8);
      await writeFile(
        join(bindingDir, "web2-original.json"),
        JSON.stringify(signedOriginal) + "\n",
        { mode: 0o600 },
      );
      const launchConfig: Web2LaunchConfiguration = {
        schema: "pirate.linux-web2-launch/1",
        release: hostInputs.release,
        applicationRelease: hostInputs.applicationRelease,
        trust: releaseTrust,
        currentAdmissionFile: admissionFile,
        minimumGeneration: 1,
        privateRuntimeDirectory,
        maintenanceDirectory: maintenanceDir,
      };
      const launchConfigPath = join(bindingDir, "web2-launch.json");
      await writeFile(launchConfigPath, JSON.stringify(launchConfig) + "\n", {
        mode: 0o600,
      });
      return { signedPolicy, launchConfigPath, hostInputs };
    };

    const spawnLauncher = (launchConfigPath: string, label: string) => {
      const output: string[] = [];
      const child = spawn(
        process.execPath,
        [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
        {
          cwd: releaseRoot,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: process.env.HOME,
            TZ: "UTC",
            TMPDIR: tmpdir(),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (d) => output.push(String(d)));
      child.stderr?.on("data", (d) => output.push(String(d)));
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
        const res = await Promise.race([
          exited,
          new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
        ]);
        if (!res) {
          child.kill("SIGKILL");
          return exited;
        }
        return res;
      };
      return {
        child,
        exited,
        stop,
        logs: () => output.join(""),
        label,
      };
    };

    const waitLauncherHttpsReady = async (
      launcher: ReturnType<typeof spawnLauncher>,
    ) => {
      await waitForCondition(
        async () => {
          if (launcher.child.exitCode !== null) {
            throw new Error(
              `launcher(${launcher.label}) exited early with ${launcher.child.exitCode}:\n${launcher.logs()}`,
            );
          }
          try {
            const res = await httpsCall({
              port: listenPort,
              ca: tlsCa,
              serverName: originHost,
              host: originHost,
              path: "/api/feed",
              method: "GET",
            });
            return res.status === 200;
          } catch {
            return false;
          }
        },
        30_000,
        `launcher_ready_${launcher.label}`,
      );
    };

    // 5. PART A — DISABLED/UNCONFIGURED INSTALL via normal full-launch.mjs:
    //    /api/feed serves 200, /api/telegram/webhook returns 404, zero Telegram SQLite state is created!
    const disabledBound = await bindAndWriteLaunchConfig(
      disabledPlanDir,
      {
        schema: "pirate.web2-telegram-policy/1",
        enabled: false,
      },
      disabledDirs,
    );
    assert.equal(disabledBound.hostInputs.release.body.graph.stateRoots.telegram, undefined);
    const disabledLauncher = spawnLauncher(
      disabledBound.launchConfigPath,
      "disabled",
    );
    cleanups.push(async () => {
      await disabledLauncher.stop();
    });
    await waitLauncherHttpsReady(disabledLauncher);

    const disabledWebhookRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/telegram/webhook",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({ update_id: 1 }),
    });
    assert.equal(
      disabledWebhookRes.status,
      404,
      "disabled Telegram install must return 404 on /api/telegram/webhook",
    );
    const disabledExit = await disabledLauncher.stop();
    assert.equal(disabledExit.code, 0, `disabled launcher exit: ${disabledLauncher.logs()}`);
    assert.equal(
      (await findFilesRecursive(dirs.telegram)).length,
      0,
      "disabled install must not create any Telegram durable state",
    );

    // 6. Start REAL host managed key agent + encrypted speech vault + community-speech.sock!
    //    ElevenLabs API key lives ONLY inside the host vault, never in workerd env or secretBindings!
    const authKey = randomBytes(32);
    const keyAgentSocketDir = join(privateRuntimeDirectory, "ka");
    await mkdir(keyAgentSocketDir, { mode: 0o700 });
    await chmod(keyAgentSocketDir, 0o700);
    const keyAgentSocket = join(keyAgentSocketDir, "agent.sock");
    const speechVaultKeyFile = join(keyAgentDir, "speech-vault.key");
    const issuerSigningKeyFile = join(keyAgentDir, "issuer.pem");
    await writeFile(speechVaultKeyFile, randomBytes(32), { mode: 0o600 });
    await writeFile(issuerSigningKeyFile, releasePkcs8, { mode: 0o600 });
    const agent = await startManagedKeyAgent({
      directory: keyAgentSocketDir,
      socket: keyAgentSocket,
      authenticationKey: authKey,
      installationId,
      lease,
      keys: [
        {
          ref: "community-speech-key",
          generation: 1,
          path: speechVaultKeyFile,
          bytes: 32,
        },
      ],
      signingKeyFile: issuerSigningKeyFile,
      trust: releaseTrust,
      permittedProfileDigests: new Set(),
      capturedRoots: [],
    });
    cleanups.push(() => agent.close());
    const keyClient = await createManagedKeyClient({
      socket: keyAgentSocket,
      installationId,
      authenticationKey: authKey,
      lease,
    });
    cleanups.push(async () => keyClient.dispose());

    const enabledBound = await bindAndWriteLaunchConfig(planDir, {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      stateRoot: dirs.telegram,
      botId: BOT_ID,
      generation: 1,
      botTokenFile,
      webhookSecretFile,
      speech: { mode: "community-speech-service" },
      apiOrigin: "https://telegram.fixture.test",
    });

    // Verify ZERO secret literals leaked into any bound/launch JSON record!
    for (const fileName of [
      "web2-binding-intent.json",
      "web2-bound-runtime.json",
      "web2-original.json",
      "web2-launch.json",
    ]) {
      const content = await readFile(join(planDir, fileName), "utf8");
      assert.equal(content.includes(BOT_TOKEN), false, `bot token leaked in ${fileName}`);
      assert.equal(content.includes(WEBHOOK_SECRET), false, `webhook secret leaked in ${fileName}`);
      assert.equal(content.includes(SIM_SPEECH_API_KEY), false, `speech key leaked in ${fileName}`);
    }

    const installedSpeech = await openInstalledCommunitySpeech(
      wizardDir,
      {
        policy: enabledBound.signedPolicy,
        trust: releaseTrust,
        lease,
      },
      {
        channel: keyClient,
        keyRef: "community-speech-key",
        keyGeneration: 1,
        send: async (request) => {
          const url = new URL(request.url);
          const apiKeyHeader = request.headers.get("xi-api-key");
          if (url.pathname === "/v1/user") {
            return Response.json(
              { subscription: { tier: "fixture" } },
              { status: apiKeyHeader === SIM_SPEECH_API_KEY ? 200 : 401 },
            );
          }
          assert.equal(url.pathname, "/v1/speech-to-text");
          speechVaultCalls++;
          if (apiKeyHeader === SIM_SPEECH_API_KEY) speechVaultSawApiKey++;
          const form = await request.formData();
          const file = form.get("file") as File;
          const raw = Buffer.from(await file.arrayBuffer()).toString("utf8");
          const matched = [...voiceTranscripts.entries()].find(([tag]) =>
            raw.includes(tag),
          );
          return Response.json({
            text: matched ? matched[1] : "unrecognized speech",
            language_code: "en",
            language_probability: 0.99,
          });
        },
      },
    );
    cleanups.push(() => installedSpeech.close());
    const savedSpeech = await installedSpeech.vault.checkAndSave({
      requestId: "1".repeat(32),
      apiKey: SIM_SPEECH_API_KEY,
      baseGeneration: null,
    });
    assert.equal(savedSpeech.state, "saved");

    // 7. PART B — SECRET CUSTODY REFUSAL: loose 0644 token file causes full-launch.mjs to fail closed with zero secret leakage!
    await chmod(botTokenFile, 0o644);
    const badPermLauncher = spawnLauncher(
      enabledBound.launchConfigPath,
      "bad-secret-perms",
    );
    const badPermExit = await badPermLauncher.exited;
    assert.notEqual(
      badPermExit.code,
      0,
      "full-launch.mjs must fail closed on 0644 Telegram secret file",
    );
    assert.equal(
      badPermLauncher.logs().includes(BOT_TOKEN),
      false,
      "launcher error output must never expose bot token",
    );
    assert.equal(
      badPermLauncher.logs().includes(WEBHOOK_SECRET),
      false,
      "launcher error output must never expose webhook secret",
    );
    await chmod(botTokenFile, 0o600);

    // Initialize the enabled Web2 state cleanly via normal full-launch.mjs before seeding the fixture song.
    const initLauncher = spawnLauncher(
      enabledBound.launchConfigPath,
      "enabled-init",
    );
    cleanups.push(async () => {
      await initLauncher.stop();
    });
    await waitLauncherHttpsReady(initLauncher);
    const initExit = await initLauncher.stop();
    assert.equal(initExit.code, 0, `enabled-init exit: ${initLauncher.logs()}`);

    // 8. Seed one real published song on-chain + D1 + 12 R2 OggS reference clips into the initialized Web2 state.
    const postId = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const ownerAuthorId = hashText("tg-launcher-owner-author") as Hex;
    const ownerAccountId = "11111111-1111-4111-8111-111111111111";
    const ownerWallet = hosted.accounts.controller.address.toLowerCase();
    const lyricsObj = createLyrics(
      {
        chainId: 6343,
        postsContract: input.config.postsContract,
        communityId,
        postId,
      },
      TWELVE_STUDY_LINES,
      "en",
    );
    const lyricsBytes = new TextEncoder().encode(canonical(lyricsObj));
    const audioBytes = new Uint8Array(4096).fill(0x42);
    const lyricsPin = await preparePin(lyricsBytes, "application/json");
    const audioPin = await preparePin(audioBytes, "audio/mpeg");
    hosted.pins.set(lyricsPin.uri, lyricsBytes);
    hosted.pins.set(audioPin.uri, audioBytes);
    const reservationId = hashText("tg-launcher-res") as Hex;
    const recordingId = hashText("tg-launcher-rec") as Hex;
    const intentJson = canonical({
      communityId,
      postId,
      reservationId,
      recordingId,
    });
    const intentSha256 = hashText(intentJson) as Hex;
    const postManifest = validatePost({
      schema: "pirate.community-post/4",
      chainId: 6343,
      postsContract: input.config.postsContract,
      communityId,
      postId,
      authorId: ownerAuthorId,
      kind: "song",
      revision: 1,
      configurationRevision: input.config.configurationRevision,
      publishedAt: hosted.state.clock,
      title: "Launcher Study Song",
      language: "en",
      rating: "general",
      media: [
        {
          role: "audio",
          uri: audioPin.uri,
          sha256: audioPin.sha256,
          byteLength: audioBytes.byteLength,
          mediaType: "audio/mpeg",
        },
        {
          role: "lyrics",
          uri: lyricsPin.uri,
          sha256: lyricsPin.sha256,
          byteLength: lyricsBytes.byteLength,
          mediaType: "application/json",
        },
      ],
      admission: {
        policyVersion: CATALOG_OWNER_POLICY_VERSION,
        policySha256: CATALOG_OWNER_POLICY_HASH,
        decision: "publish",
        rating: "general",
        coverDisplayed: false,
        evidenceSha256: hashText("tg-launcher-ev") as Hex,
        automatedContent: "deferred",
        declarationSource: "operator_declared",
      },
      registration: ABSENT_REGISTRATION,
      terms: { revision: 1, allowsDerivatives: false },
      recognition: {
        namespace: input.config.policies.recognition!.namespace,
        profileSha256: input.config.policies.recognition!.sha256,
        intentSha256,
        reservationId,
        recordingId,
      },
    });
    const postManifestBytes = new TextEncoder().encode(canonical(postManifest));
    const postManifestPin = await preparePin(
      postManifestBytes,
      "application/json",
    );
    hosted.pins.set(postManifestPin.uri, postManifestBytes);
    const publisherWallet = createWalletClient({
      account: hosted.accounts.publisher,
      chain: { ...foundry, id: 6343 },
      transport: http(hosted.proxyUrl, { retryCount: 0 }),
    });
    const publishTxHash = await publisherWallet.sendTransaction({
      to: input.config.postsContract,
      data: encodeFunctionData({
        abi: postsAbi,
        functionName: "publishRevision",
        args: [
          communityId,
          postId,
          0n,
          BigInt(input.config.configurationRevision),
          ownerAuthorId,
          0,
          postManifestPin.sha256,
          postManifestPin.uri,
        ],
      }),
    });
    await hosted.mine();

    const dbFiles = (await findFilesRecursive(dirs.database)).filter((f) =>
      f.endsWith(".sqlite"),
    );
    let seededD1Path = "";
    for (const dbFile of dbFiles) {
      const sql = new DatabaseSync(dbFile);
      try {
        const hasTable = sql
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name='publication_catalog_obligations'",
          )
          .get();
        if (hasTable) {
          const nowSec = hosted.state.clock;
          const subId = "88888888-8888-4888-8888-888888888888";
          const jobId = "99999999-9999-4999-8999-999999999999";
          sql
            .prepare(
              `INSERT INTO community_accounts(account_id, author_id, created_at) VALUES(?,?,?)`,
            )
            .run(ownerAccountId, ownerAuthorId, nowSec);
          sql
            .prepare(
              `INSERT INTO media_submissions(
                submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
                metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
                object_key,upload_state,object_etag,created_at,sealed_at
              ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              subId,
              ownerAccountId,
              ownerAuthorId,
              postId,
              "idem-tg-launcher-1",
              hashText("req-tg-launcher-1"),
              JSON.stringify({
                title: postManifest.title,
                language: postManifest.language,
                rating: postManifest.rating,
                lyricsText: lyricsObj.sourceText,
              }),
              ownerWallet,
              JSON.stringify({ mode: "owner_curated" }),
              audioPin.sha256,
              audioBytes.byteLength,
              `submissions/${subId}/audio.mp3`,
              "sealed",
              "etag-tg-launcher-1",
              nowSec,
              nowSec,
            );
          sql
            .prepare(
              `INSERT INTO publication_jobs(
                job_id,submission_id,input_hash,authority_json,phase,
                progress_json,revision,due_at,created_at,updated_at
              ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              jobId,
              subId,
              hashText("job-tg-launcher-1"),
              JSON.stringify({
                policy: { version: CATALOG_OWNER_POLICY_VERSION },
              }),
              "published",
              JSON.stringify({ transactionHash: publishTxHash }),
              1,
              nowSec,
              nowSec,
              nowSec,
            );
          sql
            .prepare(
              `INSERT INTO publication_catalog_obligations(
                job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
              ) VALUES(?,?,?,?,?,?,?,?)`,
            )
            .run(
              jobId,
              intentJson,
              intentSha256,
              reservationId,
              "complete",
              JSON.stringify({ postId, transactionHash: publishTxHash }),
              JSON.stringify({
                transactionHash: publishTxHash,
                status: "success",
              }),
              JSON.stringify({ promoted: true, reservationId }),
            );
          seededD1Path = dbFile;
        }
      } finally {
        sql.close();
      }
    }
    assert.ok(seededD1Path, "expected initialized D1 sqlite file");

    // Seed 12 R2 reference OggS clips into dirs.objects.
    const parsedLines = studySourceLines(lyricsObj).lines.map((e) => e.line);
    assert.equal(parsedLines.length, 12);
    {
      const seedItems = parsedLines.map((line, idx) => ({
        key: publicReferenceAudioKey(line),
        bytesBase64: Buffer.from(makeOggBytes(`launcher-ref-${idx}`)).toString(
          "base64",
        ),
        customMetadata: {
          communityid: line.communityId,
          postid: line.postId,
          lineid: line.lineId,
          lineversion: String(line.lineVersion),
          lyricrevision: String(line.lyricRevision),
        },
      }));
      const seedDir = join(sandbox, "r2-seed");
      await mkdir(seedDir, { mode: 0o700 });
      const seedDataFile = join(seedDir, "r2-seed.json");
      const seedWorkerFile = join(seedDir, "r2-seed.worker.mjs");
      const seedSock = join(privateRuntimeDirectory, "r2.sock");
      const seedCapnp = join(seedDir, "r2-seed.capnp");
      await writeFile(seedDataFile, JSON.stringify(seedItems));
      await writeFile(
        seedWorkerFile,
        `export default {
  async fetch(_req, env) {
    const items = JSON.parse(env.SEED_ITEMS_JSON);
    for (const item of items) {
      const bin = Uint8Array.from(atob(item.bytesBase64), (c) => c.charCodeAt(0));
      await env.MEDIA.put(item.key, bin, { customMetadata: item.customMetadata });
    }
    return Response.json({ seeded: items.length });
  },
};\n`,
      );
      const q = (v: string) => JSON.stringify(v);
      await writeFile(
        seedCapnp,
        `using Workerd=import ${q(join(releaseRoot, "workerd.capnp"))};
const config :Workerd.Config=(extensions=[(modules=[
  (name="miniflare:shared",esModule=embed ${q(join(releaseRoot, "shared.worker.js"))}),
  (name="miniflare:zod",esModule=embed ${q(join(releaseRoot, "zod.worker.js"))})
])],services=[
  (name="media-entry",worker=(modules=[(name="entry.mjs",esModule=embed ${q(join(releaseRoot, "object-entry.worker.js"))})],compatibilityDate="2026-08-06",compatibilityFlags=["nodejs_compat","service_binding_extra_handlers"],bindings=[(name="MINIFLARE_NAMESPACE",text=${q("objects-" + durableScope)}),(name="MINIFLARE_OBJECT",durableObjectNamespace=(serviceName="media-backend",className="R2BucketObject"))],globalOutbound="deny")),
  (name="media-backend",worker=(modules=[(name="entry.mjs",esModule=embed ${q(join(releaseRoot, "bucket.worker.js"))})],compatibilityDate="2026-08-06",compatibilityFlags=["nodejs_compat","service_binding_extra_handlers","experimental"],bindings=[(name="MINIFLARE_BLOBS",service="object-storage")],durableObjectNamespaces=[(className="R2BucketObject",uniqueKey=${q("objects-v1-" + durableScope)},enableSql=true)],durableObjectStorage=(localDisk="object-storage"),globalOutbound="deny")),
  (name="object-storage",disk=(path=${q(dirs.objects)},writable=true,allowDotfiles=true)),
  (name="seed",worker=(modules=[(name="entry.mjs",esModule=embed ${q(seedWorkerFile)})],compatibilityDate="2026-08-06",bindings=[(name="MEDIA",r2Bucket="media-entry"),(name="SEED_ITEMS_JSON",text=embed ${q(seedDataFile)})],globalOutbound="deny")),
  (name="deny",network=(allow=[]))
],sockets=[(name="seed",address=${q("unix:" + seedSock)},http=(),service="seed")]);\n`,
      );
      const seedChild: ChildProcess = spawn(
        workerdPath,
        ["serve", "--experimental", "--import-path", "/", seedCapnp],
        { cwd: releaseRoot, stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        const seedRes = await waitForUnixPost(seedSock, "/seed", 15_000);
        assert.equal(seedRes.status, 200);
        assert.equal(
          (JSON.parse(seedRes.body) as { seeded: number }).seeded,
          12,
        );
      } finally {
        seedChild.kill("SIGTERM");
        await new Promise<void>((r) => seedChild.once("exit", () => r()));
      }
    }

    // 9. PART C — ENABLED OPT-IN TELEGRAM via normal full-launch.mjs + host COMMUNITY_SPEECH_SERVICE vault!
    const postWebhook = (payload: unknown, secret = WEBHOOK_SECRET) =>
      httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/telegram/webhook",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": secret,
        },
        body: JSON.stringify(payload),
      });

    const boot1 = spawnLauncher(enabledBound.launchConfigPath, "enabled-boot-1");
    cleanups.push(async () => {
      await boot1.stop();
    });
    await waitLauncherHttpsReady(boot1);

    assert.equal((await postWebhook({ update_id: 900 }, "bad-secret")).status, 403);

    // /start -> terse Songs picker + pin
    const startUpdate = {
      update_id: 1001,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 8001, type: "private" },
        from: { id: 8001, is_bot: false },
        text: "/start",
      },
    };
    assert.equal((await postWebhook(startUpdate)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendMessage" && e.chatId === "8001",
        ) &&
        telegramEvents.some(
          (e) => e.method === "pinChatMessage" && e.chatId === "8001",
        ),
      15_000,
      "launcher_start_picker_and_pin",
    );
    const pickerEvent = telegramEvents.find(
      (e) => e.method === "sendMessage" && e.chatId === "8001",
    )!;
    assert.ok(pickerEvent.text?.startsWith("Songs"));
    const songCallbackData = (
      pickerEvent.replyMarkup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data!;

    // Pick song -> ForceReply sendVoice with OggS reference audio
    const pickUpdate = {
      update_id: 1002,
      callback_query: {
        id: "cb-1002",
        from: { id: 8001, is_bot: false },
        data: songCallbackData,
        message: {
          message_id: pickerEvent.messageId!,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 8001, type: "private" },
          from: { id: Number(BOT_ID), is_bot: true },
        },
      },
    };
    assert.equal((await postWebhook(pickUpdate)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendVoice" && e.chatId === "8001",
        ),
      15_000,
      "launcher_first_voice_prompt",
    );
    const firstPrompt = telegramEvents.find(
      (e) => e.method === "sendVoice" && e.chatId === "8001",
    )!;
    assert.equal(firstPrompt.voiceMagic, "OggS");

    // 1 incorrect voice reply -> host speech vault called, zero transcript leaked, stays on same lyric
    const privateWrongSentinel = "PRIVATE_LAUNCHER_SPEECH_SENTINEL_4421";
    const wrongFileId = "launcher-voice-wrong";
    voiceBlobs.set(wrongFileId, makeOggBytes(wrongFileId));
    voiceTranscripts.set(wrongFileId, privateWrongSentinel);
    assert.equal(
      (
        await postWebhook({
          update_id: 1003,
          message: {
            message_id: 11,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 8001, type: "private" },
            from: { id: 8001, is_bot: false },
            reply_to_message: {
              message_id: firstPrompt.messageId!,
              from: { id: Number(BOT_ID), is_bot: true },
            },
            voice: {
              file_id: wrongFileId,
              file_unique_id: `uniq-${wrongFileId}`,
              duration: 2,
              mime_type: "audio/ogg",
              file_size: voiceBlobs.get(wrongFileId)!.byteLength,
            },
          },
        })
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.filter(
          (e) => e.method === "sendVoice" && e.chatId === "8001",
        ).length >= 2,
      15_000,
      "launcher_retry_same_line",
    );
    assert.ok(
      telegramEvents.some(
        (e) =>
          e.method === "sendMessage" &&
          e.chatId === "8001" &&
          e.text === "Incorrect. Try again.",
      ),
    );
    assert.equal(
      JSON.stringify(telegramEvents).includes(privateWrongSentinel),
      false,
    );

    // Complete all 10 exercises of the guest voice lesson via host speech vault!
    let nextUpdateId = 1004;
    let nextMsgId = 12;
    let completedVoiceUpdate: Record<string, unknown> | undefined;
    for (let step = 0; step < 10; step++) {
      const prompts = telegramEvents.filter(
        (e) => e.method === "sendVoice" && e.chatId === "8001",
      );
      const currentPrompt = prompts.at(-1)!;
      const expectedLine = currentPrompt.caption!.slice("Say it back:\n".length);
      const fileId = `launcher-voice-ok-${step}`;
      voiceBlobs.set(fileId, makeOggBytes(fileId));
      voiceTranscripts.set(fileId, expectedLine);
      const voiceUpdate = {
        update_id: nextUpdateId++,
        message: {
          message_id: nextMsgId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 8001, type: "private" },
          from: { id: 8001, is_bot: false },
          reply_to_message: {
            message_id: currentPrompt.messageId!,
            from: { id: Number(BOT_ID), is_bot: true },
          },
          voice: {
            file_id: fileId,
            file_unique_id: `uniq-${fileId}`,
            duration: 2,
            mime_type: "audio/ogg",
            file_size: voiceBlobs.get(fileId)!.byteLength,
          },
        },
      };
      if (step === 0) completedVoiceUpdate = voiceUpdate;
      const beforeVoiceCount = prompts.length;
      assert.equal((await postWebhook(voiceUpdate)).status, 200);
      if (step < 9) {
        await waitForCondition(
          () =>
            telegramEvents.filter(
              (e) => e.method === "sendVoice" && e.chatId === "8001",
            ).length >=
            beforeVoiceCount + 1,
          15_000,
          `launcher_prompt_${step + 1}`,
        );
      } else {
        await waitForCondition(
          () =>
            telegramEvents.some(
              (e) =>
                e.method === "sendMessage" &&
                e.chatId === "8001" &&
                e.text?.startsWith("Great work!"),
            ),
          15_000,
          "launcher_lesson_complete",
        );
      }
    }
    assert.equal(speechVaultCalls, 11, "all 11 speech calls must traverse host COMMUNITY_SPEECH_SERVICE");
    assert.equal(speechVaultSawApiKey, 11, "host speech vault must attach xi-api-key on every outbound call");

    // Stop Boot #1 cleanly via SIGTERM.
    const boot1Exit = await boot1.stop();
    assert.equal(boot1Exit.code, 0, `boot1 unclean exit: ${boot1.logs()}`);

    // Verify zero new community_accounts and zero secret/transcript leakage on disk!
    {
      const d1Sql = new DatabaseSync(seededD1Path, { readOnly: true });
      try {
        const accountCount = (
          d1Sql
            .prepare("SELECT COUNT(*) AS c FROM community_accounts")
            .get() as { c: number }
        ).c;
        assert.equal(accountCount, 1);
      } finally {
        d1Sql.close();
      }
    }
    const tgDiskFiles = await findFilesRecursive(dirs.telegram);
    assert.ok(tgDiskFiles.some((f) => f.endsWith(".sqlite")));
    for (const file of tgDiskFiles) {
      const raw = await readFile(file);
      assert.equal(raw.includes(Buffer.from(privateWrongSentinel, "utf8")), false);
      assert.equal(raw.includes(Buffer.from(BOT_TOKEN, "utf8")), false);
      assert.equal(raw.includes(Buffer.from(WEBHOOK_SECRET, "utf8")), false);
      assert.equal(raw.includes(Buffer.from(SIM_SPEECH_API_KEY, "utf8")), false);
    }

    // 10. COLD RESTART via normal full-launch.mjs (Boot #2) -> redelivery produces ZERO duplicate effects!
    const eventsBeforeRestart = telegramEvents.length;
    const speechBeforeRestart = speechVaultCalls;
    const boot2 = spawnLauncher(enabledBound.launchConfigPath, "enabled-boot-2");
    cleanups.push(async () => {
      await boot2.stop();
    });
    await waitLauncherHttpsReady(boot2);

    assert.equal((await postWebhook(startUpdate)).status, 200);
    assert.equal((await postWebhook(pickUpdate)).status, 200);
    assert.equal((await postWebhook(completedVoiceUpdate!)).status, 200);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      telegramEvents.length,
      eventsBeforeRestart,
      "redelivery after full-launch.mjs cold restart must produce zero duplicate Telegram deliveries",
    );
    assert.equal(
      speechVaultCalls,
      speechBeforeRestart,
      "redelivery after full-launch.mjs cold restart must produce zero duplicate speech vault calls",
    );
    assert.equal(
      (
        await postWebhook({
          ...startUpdate,
          message: { ...startUpdate.message, text: "/songs" },
        })
      ).status,
      409,
    );

    const boot2Exit = await boot2.stop();
    assert.equal(boot2Exit.code, 0, `boot2 unclean exit: ${boot2.logs()}`);
  },
);
