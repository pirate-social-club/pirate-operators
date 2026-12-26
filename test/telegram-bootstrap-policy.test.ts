import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { openInstalledCommunityTelegram } from "../deploy/linux/community-telegram-bootstrap.ts";
import { fetchCommunityTelegramSocket } from "../deploy/linux/community-telegram-socket.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import {
  applyWeb2TelegramToGraph,
  verifyWeb2TelegramSecretCustody,
  type Web2TelegramPolicySelection,
} from "../deploy/linux/web2-telegram-release.ts";

const TEST_BOT_ID = "9121969577";
const TEST_BOT_CREDENTIAL = `${TEST_BOT_ID}:FixturePolicyCheckValue_0123456789`;
const TEST_REQUEST_ID = "0123456789abcdef0123456789abcdef";

function makeBaseGraph(rootPrefix = "/var/lib/pirate"): NativeGraph {
  const scope = "a".repeat(64);
  return {
    installationId: "inst-telegram-policy-test",
    durableScope: scope,
    releaseRoot: `${rootPrefix}/release`,
    schemaPath: `${rootPrefix}/schema.sql`,
    stateRoots: {
      database: `${rootPrefix}/db`,
      objects: `${rootPrefix}/objects`,
      jobs: `${rootPrefix}/jobs`,
      scheduler: `${rootPrefix}/scheduler`,
    },
    socket: `${rootPrefix}/runtime.sock`,
    applicationBindings: [],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler"],
    queueConfiguration: { scope },
    maintenanceConfiguration: { scope },
    directoryRuntimeBinding: "https://directory.example",
    allowedOrigins: ["https://api.telegram.org"],
    secretBindings: [],
    listenAddress: "127.0.0.1:8443",
    tls: {
      keyFile: `${rootPrefix}/tls.key`,
      certificateFile: `${rootPrefix}/tls.crt`,
    },
    migrationPlanFile: `${rootPrefix}/migrations.json`,
    probePlanFile: `${rootPrefix}/probe.json`,
    readbackKeyFile: `${rootPrefix}/readback.key`,
  };
}

function makeRecordingTransport() {
  const seenUrls: string[] = [];
  let webhookUrl = "";
  const transport: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    seenUrls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/getMe")) {
      return Response.json({
        ok: true,
        result: {
          id: Number(TEST_BOT_ID),
          is_bot: true,
          username: "policy_test_bot",
        },
      });
    }
    if (parsed.pathname.endsWith("/getWebhookInfo")) {
      return Response.json({ ok: true, result: { url: webhookUrl } });
    }
    if (parsed.pathname.endsWith("/setWebhook")) {
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as { url?: unknown })
          : {};
      if (typeof body.url === "string") webhookUrl = body.url;
      return Response.json({ ok: true, result: true });
    }
    if (parsed.pathname.endsWith("/deleteWebhook")) {
      webhookUrl = "";
      return Response.json({ ok: true, result: true });
    }
    if (parsed.pathname.endsWith("/setMyCommands")) {
      return Response.json({ ok: true, result: true });
    }
    if (/\/send(Message|Audio)$/.test(parsed.pathname)) {
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    return Response.json({ ok: false }, { status: 404 });
  };
  return { seenUrls, transport };
}

async function createSignedFixture(
  telegram: Web2TelegramPolicySelection,
) {
  const rawRoot = await mkdtemp(join(tmpdir(), "tgp-"));
  const root = await realpath(rawRoot);
  await chmod(root, 0o700);
  const stateRoot = join(root, "state");
  const leaseDir = join(root, "lease");
  await mkdir(stateRoot, { mode: 0o700 });
  await mkdir(leaseDir, { mode: 0o700 });

  const keys = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "telegram-policy-issuer-1",
    spki: keys.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const signingDer = new Uint8Array(
    keys.privateKey.export({ format: "der", type: "pkcs8" }),
  );

  const identity = await processIdentity(process.pid);
  assert(identity, "process_identity_required");
  const installationId = "inst-telegram-policy-test";
  const lease = await acquireOperation(
    leaseDir,
    "op-telegram-policy-test",
    installationId,
    { test: "telegram-bootstrap-policy" },
    identity.pidNamespace,
  );

  const { directoryRuntimeBinding: _ignored, ...policyGraph } =
    makeBaseGraph(root);
  const digest = "b".repeat(64);
  const body: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: digest,
    bootstrapSourceDigest: digest,
    installationId,
    generation: 1,
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000,
    origin: "https://community.example",
    hostFingerprint: "host-fp-telegram-policy",
    graph: policyGraph,
    target: {} as InstalledTarget,
    ingress: {} as PublicIngress,
    currentAdmissionFile: join(root, "admission.json"),
    bindingDirectory: join(root, "binding"),
    nativeRuntimeDirectory: join(root, "native"),
    telegram,
  };
  const policy = signRecord(body, trust, signingDer);

  return {
    root,
    stateRoot,
    binding: { policy, trust, lease },
    signed: (candidate: Web2RuntimeBindingPolicy) => signRecord(candidate, trust, signingDer),
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function exerciseBootstrapRoundtrip(
  opened: Awaited<ReturnType<typeof openInstalledCommunityTelegram>>,
) {
  const connectPayload = {
    botToken: TEST_BOT_CREDENTIAL,
    requestId: TEST_REQUEST_ID,
    baseGeneration: 0,
  };
  const outcome = await opened.setup.act(
    "telegram-connect",
    connectPayload,
    { origin: "https://community.example" },
  );
  assert.equal(outcome.action, "telegram-connect");
  assert.equal(outcome.state, "connected");

  const proxyReply = await fetchCommunityTelegramSocket(
    opened.socketPath,
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": TEST_BOT_ID,
        "x-pirate-telegram-generation": String(outcome.generation),
      },
      body: JSON.stringify({ chat_id: 1, text: "hello" }),
    }),
  );
  assert.equal(proxyReply.status, 200);
}

test("bootstrap honors signed policy apiOrigin when caller omits it", async () => {
  const policyOrigin = "https://policy-api.example";
  const fixture = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
    apiOrigin: policyOrigin,
  });
  const { seenUrls, transport } = makeRecordingTransport();
  let opened:
    | Awaited<ReturnType<typeof openInstalledCommunityTelegram>>
    | undefined;
  try {
    opened = await openInstalledCommunityTelegram(
      fixture.stateRoot,
      fixture.binding,
      { transport },
    );
    await exerciseBootstrapRoundtrip(opened);
    assert(seenUrls.length >= 3);
    assert(seenUrls.some((url) => url.startsWith(`${policyOrigin}/bot`) && url.endsWith("/getMe")));
    assert(seenUrls.some((url) => url.startsWith(`${policyOrigin}/bot`) && url.endsWith("/setWebhook")));
    assert(seenUrls.some((url) => url.startsWith(`${policyOrigin}/bot`) && url.endsWith("/sendMessage")));
    for (const url of seenUrls) {
      assert.equal(new URL(url).origin, policyOrigin);
    }
  } finally {
    await opened?.close();
    await fixture.cleanup();
  }
});

test("bootstrap allows matching caller and signed policy apiOrigin", async () => {
  const policyOrigin = "https://policy-api.example";
  const fixture = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
    apiOrigin: policyOrigin,
  });
  const { seenUrls, transport } = makeRecordingTransport();
  let opened:
    | Awaited<ReturnType<typeof openInstalledCommunityTelegram>>
    | undefined;
  try {
    opened = await openInstalledCommunityTelegram(
      fixture.stateRoot,
      fixture.binding,
      { apiOrigin: policyOrigin, transport },
    );
    await exerciseBootstrapRoundtrip(opened);
    assert(seenUrls.length >= 3);
    for (const url of seenUrls) {
      assert.equal(new URL(url).origin, policyOrigin);
    }
  } finally {
    await opened?.close();
    await fixture.cleanup();
  }
});

test("bootstrap preserves caller apiOrigin when policy omits it", async () => {
  const callerOrigin = "https://caller-api.example";
  const fixture = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
  });
  const { seenUrls, transport } = makeRecordingTransport();
  let opened:
    | Awaited<ReturnType<typeof openInstalledCommunityTelegram>>
    | undefined;
  try {
    opened = await openInstalledCommunityTelegram(
      fixture.stateRoot,
      fixture.binding,
      { apiOrigin: callerOrigin, transport },
    );
    await exerciseBootstrapRoundtrip(opened);
    assert(seenUrls.length >= 3);
    assert(seenUrls.some((url) => url.endsWith("/getMe")));
    assert(seenUrls.some((url) => url.endsWith("/sendMessage")));
    for (const url of seenUrls) {
      assert.equal(new URL(url).origin, callerOrigin);
    }
  } finally {
    await opened?.close();
    await fixture.cleanup();
  }
});

test("bootstrap refuses caller apiOrigin conflicting with signed policy", async () => {
  const fixture = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
    apiOrigin: "https://policy-api.example",
  });
  const { transport } = makeRecordingTransport();
  try {
    await assert.rejects(
      () =>
        openInstalledCommunityTelegram(fixture.stateRoot, fixture.binding, {
          apiOrigin: "https://override-api.example",
          transport,
        }),
      (error: unknown) => {
        const err = error as { message?: string; status?: number };
        assert.equal(err.message, "community_telegram_api_origin_mismatch");
        assert.equal(err.status, 409);
        return true;
      },
    );
  } finally {
    await fixture.cleanup();
  }
});

test("openInstalledCommunityTelegram validates signed policy.telegram before opening", async () => {
  const invalidOriginFixture = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
    apiOrigin: "http://insecure-api.example",
  });
  try {
    await assert.rejects(
      () =>
        openInstalledCommunityTelegram(
          invalidOriginFixture.stateRoot,
          invalidOriginFixture.binding,
        ),
      /web2_telegram_api_origin_invalid/,
    );
  } finally {
    await invalidOriginFixture.cleanup();
  }

  const unknownFieldPolicy = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
    unexpectedField: "bad",
  } as unknown as Web2TelegramPolicySelection;
  const unknownFieldFixture = await createSignedFixture(unknownFieldPolicy);
  try {
    await assert.rejects(
      () =>
        openInstalledCommunityTelegram(
          unknownFieldFixture.stateRoot,
          unknownFieldFixture.binding,
        ),
      /web2_telegram_policy_unknown_field:unexpectedField/,
    );
  } finally {
    await unknownFieldFixture.cleanup();
  }
});

test("applyWeb2TelegramToGraph allows disjoint sibling stateRoot", () => {
  const base = makeBaseGraph();
  const applied = applyWeb2TelegramToGraph(base, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/db-telegram",
  });
  assert.equal(applied.telegramEnabled, true);
  assert.equal(applied.graph.stateRoots.telegram, "/var/lib/pirate/db-telegram");
});

test("applyWeb2TelegramToGraph refuses overlapping stateRoot paths", () => {
  const base = makeBaseGraph();
  base.stateRoots.objects = "/var/lib/pirate/objects/";

  const collidingRoots = [
    "/var/lib/pirate/db",
    "/var/lib/pirate/db/",
    "/var/lib/pirate/objects",
    "/var/lib/pirate/./db",
    "/var/lib/pirate/db/telegram",
    "/var/lib/pirate/db/deep/telegram",
    "/var/lib/pirate/db/..nested",
    "/var/lib/pirate",
    "/var/lib",
  ];

  for (const stateRoot of collidingRoots) {
    assert.throws(
      () =>
        applyWeb2TelegramToGraph(base, {
          schema: "pirate.web2-telegram-policy/1",
          enabled: true,
          mode: "wizard-managed",
          stateRoot,
        }),
      /web2_telegram_state_root_collision/,
      `expected stateRoot collision for ${stateRoot}`,
    );
  }
});

test("custody check refuses tampered static bindings in wizard mode", async () => {
  const base = makeBaseGraph();
  const { graph } = applyWeb2TelegramToGraph(base, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
  });

  await verifyWeb2TelegramSecretCustody(graph);

  const tamperedBotId = structuredClone(graph);
  tamperedBotId.applicationBindings.push({
    name: "TELEGRAM_BOT_ID",
    text: TEST_BOT_ID,
  });
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(tamperedBotId),
    /web2_telegram_wizard_managed_static_binding_refused/,
  );

  const tamperedGeneration = structuredClone(graph);
  tamperedGeneration.applicationBindings.push({
    name: "TELEGRAM_BOT_GENERATION",
    text: "1",
  });
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(tamperedGeneration),
    /web2_telegram_wizard_managed_static_binding_refused/,
  );

  const tamperedStaticSecret = structuredClone(graph);
  tamperedStaticSecret.secretBindings.push({
    name: "TELEGRAM_BOT_TOKEN",
    path: "/var/lib/pirate/tampered-bot-cred",
  });
  await assert.rejects(
    () => verifyWeb2TelegramSecretCustody(tamperedStaticSecret),
    /web2_telegram_wizard_managed_static_secret_refused/,
  );
});

test("installed upgrade owns the connected Telegram socket only under the same Wizard custody", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const { openUpgradeTelegram } = await import("../deploy/linux/web2-upgrade-telegram.ts");
  const { waitForCommunityTelegramSocket } = await import("../deploy/linux/community-telegram-socket.ts");
  const f = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram", apiOrigin: "https://policy-api.example",
  });
  t.after(() => f.cleanup());
  const { trust, lease, policy } = f.binding;
  const { installationId, graph } = policy.body;
  const { transport, seenUrls } = makeRecordingTransport();
  const initial = await openInstalledCommunityTelegram(f.stateRoot, f.binding, { transport });
  try {
    await exerciseBootstrapRoundtrip(initial);
    // The largest song the site takes, and the form around it, pass.
    const song = await fetchCommunityTelegramSocket(
      initial.socketPath,
      new Request("https://telegram.internal/v1/bot/sendAudio", {
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=song",
          "x-pirate-telegram-bot-id": TEST_BOT_ID,
          "x-pirate-telegram-generation": "1",
        },
        body: new Uint8Array(25 * 1024 * 1024 + 64 * 1024),
      }),
    );
    assert.equal(song.status, 200);
  } finally {
    await initial.close();
  }
  const calls = seenUrls.length;
  const serviceConfigurationFile = join(f.root, "web2-local-installation.json");
  const runtimeProfileFile = join(f.root, "runtime.json");
  const controlDirectory = join(f.root, "lease");
  const save = (path: string, data: unknown) => writeFile(path, JSON.stringify(data), { mode: 0o600 });
  await mkdir(join(f.root, "service-secrets"), { mode: 0o700 });
  await save(serviceConfigurationFile, { schema: "pirate.web2-local-installation/1", trust, runtimeProfileFile });
  await save(runtimeProfileFile, {
    installationId, wizardDirectory: f.stateRoot, pairingNonceDirectory: join(f.root, "nonce"),
    frontPort: 17631, innerPort: 17632, backendConfigurationFile: join(graph.releaseRoot, "source/backend.ts"),
  });
  const backend = {
    schema: "pirate.production-web2-bootstrap/1", trust, installationId, controlDirectory,
    wizardDirectory: f.stateRoot, bindingPolicy: policy,
  };
  const backendFile = join(f.root, "service-secrets/backend.json");
  const expected = { botId: TEST_BOT_ID, generation: 1 };
  const input = { serviceConfigurationFile, controlDirectory, lease, trust, policies: [policy], expected };
  await save(backendFile, { ...backend, wizardDirectory: f.root });
  await assert.rejects(openUpgradeTelegram(input), /web2_upgrade_telegram_binding_changed/);
  await save(backendFile, backend);
  const unavailable = () => assert.rejects(
    waitForCommunityTelegramSocket(graph.readbackKeyFile, { timeoutMs: 50 }),
    /community_telegram_socket_required|ECONNREFUSED/,
  );
  await unavailable();
  await assert.rejects(openUpgradeTelegram({ ...input, expected: { ...expected, generation: 2 } }), /web2_upgrade_telegram_custody/);
  await assert.rejects(openUpgradeTelegram({ ...input, expected: { ...expected, botId: "123456" } }), /web2_upgrade_telegram_custody/);
  await assert.rejects(openUpgradeTelegram({ ...input, expected: undefined }), /web2_upgrade_telegram_custody/);
  const current = policy.body.telegram;
  assert(current?.enabled && current.mode === "wizard-managed");
  const redirected = f.signed({ ...policy.body, generation: 2,
    telegram: { ...current, apiOrigin: "https://other.example" } });
  await assert.rejects(openUpgradeTelegram({ ...input, policies: [policy, redirected] }), /web2_upgrade_telegram_binding_changed/);
  const { rename, readFile } = await import("node:fs/promises");
  for (const [file, wrong] of [
    [initial.setup.generationTokenPath(1), TEST_BOT_CREDENTIAL.replace(TEST_BOT_ID, "1234567")],
    [initial.setup.generationTokenPath(1), "bad"],
    [initial.setup.generationSecretPath(1), "bad"],
  ] as const) {
    const delivered = await readFile(initial.setup.tokenPath);
    const webhook = await readFile(initial.setup.secretPath);
    const bytes = await readFile(file);
    try {
      await writeFile(file, wrong);
      await assert.rejects(openUpgradeTelegram(input, { transport }), /web2_upgrade_telegram_custody/);
      assert((await readFile(initial.setup.tokenPath)).equals(delivered));
      assert((await readFile(initial.setup.secretPath)).equals(webhook));
      await unavailable();
    } finally {
      await writeFile(file, bytes);
    }
  }
  for (const file of [initial.setup.statePath, initial.setup.generationTokenPath(1), initial.setup.generationSecretPath(1)]) {
    await rename(file, file + ".aside");
    try {
      await assert.rejects(openUpgradeTelegram(input), /web2_upgrade_telegram_custody/);
      await unavailable();
    } finally {
      await rename(file + ".aside", file);
    }
  }
  const owner = await openUpgradeTelegram(input, { transport });
  assert(owner);
  try {
    const socket = await waitForCommunityTelegramSocket(graph.readbackKeyFile);
    const response = await fetchCommunityTelegramSocket(socket, new Request("https://telegram.internal/v1/active"));
    assert.equal(response.status, 200);
    const active = await response.json() as { botId: string; generation: number };
    assert.equal(active.botId, TEST_BOT_ID);
    assert.equal(active.generation, 1);
    assert.equal(seenUrls.length, calls);
  } finally {
    await owner.close();
  }
  await unavailable();

  // Enabling Telegram uses the signed successor. Rolling back to a release
  // without the bot must not create a socket or a new custody directory.
  const { telegram: _off, ...off } = policy.body;
  const disabled = f.signed(off);
  const successor = f.signed({ ...policy.body, generation: 2 });
  await save(backendFile, { ...backend, bindingPolicy: disabled });
  const changing = { ...input, policies: [disabled, successor], expected: { disconnected: true as const, generation: 0 } };
  await rename(initial.setup.directory, initial.setup.directory + ".aside");
  assert.equal(await openUpgradeTelegram({ ...changing, usePrior: true }), undefined);
  await unavailable();
  const enabled = await openUpgradeTelegram(changing, { transport });
  assert(enabled);
  try {
    const probe = await fetchCommunityTelegramSocket(enabled.socketPath, new Request("https://telegram.internal/v1/active"));
    assert.equal(probe.status, 404);
    assert.equal(seenUrls.length, calls);
  } finally {
    await enabled.close();
  }
  await assert.rejects(openUpgradeTelegram({ ...changing, policies: [successor, disabled] }), /web2_upgrade_telegram_binding_changed/);
});

test("an upgrade passes over a bot connection Telegram has not confirmed, and keeps it", async (t) => {
  const { readFile, rename, writeFile } = await import("node:fs/promises");
  const { installedTelegram, openUpgradeTelegram } = await import("../deploy/linux/web2-upgrade-telegram.ts");
  const f = await createSignedFixture({
    schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram", apiOrigin: "https://policy-api.example",
  });
  t.after(() => f.cleanup());
  const { trust, lease, policy } = f.binding;
  const { installationId, graph } = policy.body;
  const telegram = makeRecordingTransport();
  let down = true;
  const transport: typeof fetch = async (input, init) =>
    down && /\/(set|delete)Webhook$/.test(new URL(input instanceof Request ? input.url : String(input)).pathname)
      ? Response.json({ ok: false }, { status: 502 })
      : telegram.transport(input, init);
  const serviceConfigurationFile = join(f.root, "web2-local-installation.json");
  const runtimeProfileFile = join(f.root, "runtime.json");
  const controlDirectory = join(f.root, "lease");
  const save = (path: string, data: unknown) => writeFile(path, JSON.stringify(data), { mode: 0o600 });
  await mkdir(join(f.root, "service-secrets"), { mode: 0o700 });
  await save(serviceConfigurationFile, { schema: "pirate.web2-local-installation/1", trust, runtimeProfileFile });
  await save(runtimeProfileFile, {
    installationId, wizardDirectory: f.stateRoot, pairingNonceDirectory: join(f.root, "nonce"),
    frontPort: 17631, innerPort: 17632, backendConfigurationFile: join(graph.releaseRoot, "source/backend.ts"),
  });
  await save(join(f.root, "service-secrets/backend.json"), {
    schema: "pirate.production-web2-bootstrap/1", trust, installationId, controlDirectory,
    wizardDirectory: f.stateRoot, bindingPolicy: policy,
  });

  /** What the owner approves before the stop must hold after it. */
  async function upgrade(state: string) {
    const site = await openInstalledCommunityTelegram(f.stateRoot, f.binding, { transport });
    const before = await site.setup.read();
    const bytes = await readFile(site.setup.statePath, "utf8");
    await site.close();
    assert.equal(before.state, state);
    const expected = await installedTelegram(f.stateRoot);
    const opened = await openUpgradeTelegram(
      { serviceConfigurationFile, controlDirectory, lease, trust, policies: [policy], expected }, { transport });
    assert(opened);
    await opened.close();
    assert.equal(await readFile(site.setup.statePath, "utf8"), bytes);
    return expected;
  }
  const act = async (action: "telegram-connect" | "telegram-disconnect", body: Record<string, unknown>) => {
    const site = await openInstalledCommunityTelegram(f.stateRoot, f.binding, { transport });
    try {
      await site.setup.act(action, body, { origin: "https://community.example" });
    } finally {
      await site.close();
    }
  };
  const connection = { botToken: TEST_BOT_CREDENTIAL, requestId: TEST_REQUEST_ID, baseGeneration: 0 };
  await act("telegram-connect", connection);
  assert.deepEqual(await upgrade("pending"), { disconnected: true, generation: 0 });
  // The same connection is finished afterwards.
  down = false;
  await act("telegram-connect", connection);
  const connected = await upgrade("connected");
  assert("botId" in connected && connected.botId === TEST_BOT_ID);
  // Missing, empty, or foreign secret files count as not connected across
  // Settings, /v1/active, and the upgrade so an update is not refused.
  const site = await openInstalledCommunityTelegram(f.stateRoot, f.binding, { transport });
  const tokenFile = site.setup.generationTokenPath(connected.generation);
  const secretFile = site.setup.generationSecretPath(connected.generation);
  await site.close();
  const savedToken = await readFile(tokenFile);
  const savedSecret = await readFile(secretFile);
  for (const [file, bad, restore] of [
    [tokenFile, null, savedToken],
    [tokenFile, "", savedToken],
    [tokenFile, TEST_BOT_CREDENTIAL.replace(TEST_BOT_ID, "1234567") + "\n", savedToken],
    [secretFile, null, savedSecret],
    [secretFile, "", savedSecret],
    [secretFile, "wrong\n", savedSecret],
  ] as const) {
    if (bad === null) await rename(file, file + ".aside");
    else await writeFile(file, bad, { mode: 0o600 });
    try {
      const expected = await installedTelegram(f.stateRoot);
      assert.deepEqual(expected, { disconnected: true, generation: connected.generation });
      const opened = await openUpgradeTelegram(
        { serviceConfigurationFile, controlDirectory, lease, trust, policies: [policy], expected },
        { transport },
      );
      assert(opened);
      try {
        const active = await fetchCommunityTelegramSocket(
          opened.socketPath,
          new Request("https://telegram.internal/v1/active"),
        );
        assert.equal(active.status, 404);
      } finally {
        await opened.close();
      }
    } finally {
      if (bad === null) await rename(file + ".aside", file);
      else await writeFile(file, restore, { mode: 0o600 });
    }
  }
  down = true;
  await act("telegram-disconnect", { baseGeneration: connected.generation });
  assert.deepEqual(await upgrade("disconnecting"), { disconnected: true, generation: connected.generation });
});
