import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOperation,
  hash,
  processIdentity,
  type OperationLease,
} from "../deploy/linux/backend-state.ts";
import {
  createManagedKeyClient,
  MANAGED_KEY_CHANNEL_TIMEOUT_MS,
  startManagedKeyAgent,
  type ManagedKeyChannelClock,
} from "../deploy/linux/managed-key-channel.ts";

interface ScheduledTimer {
  id: number;
  at: number;
  ms: number;
  callback: () => void;
  cleared: boolean;
}

function createVirtualClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();
  const scheduledDurations: number[] = [];

  const clock: Required<ManagedKeyChannelClock> = {
    now: () => currentMs,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      scheduledDurations.push(ms);
      timers.set(id, { id, at: currentMs + ms, ms, callback, cleared: false });
      return id;
    },
    clearTimeout: (handle) => {
      const entry = timers.get(handle as number);
      if (entry) {
        entry.cleared = true;
        timers.delete(entry.id);
      }
    },
  };

  function advanceBy(ms: number) {
    assert(ms >= 0);
    const target = currentMs + ms;
    for (;;) {
      let earliest: ScheduledTimer | undefined;
      for (const entry of timers.values()) {
        if (entry.cleared || entry.at > target) continue;
        if (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentMs = earliest.at;
      earliest.callback();
    }
    currentMs = target;
  }

  return {
    clock,
    advanceBy,
    scheduledDurations,
    pendingCount: () => timers.size,
  };
}

function signPacket(key: Uint8Array, request: Record<string, unknown>) {
  const mac = createHmac("sha256", key)
    .update(JSON.stringify(request))
    .digest("hex");
  return { request, mac };
}

async function sendRawPacket(socketPath: string, packet: unknown): Promise<Record<string, unknown> | null> {
  return await new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (value: Record<string, unknown> | null, error?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.once("connect", () => {
      socket.write(JSON.stringify(packet) + "\n");
    });
    socket.on("data", (chunk) => {
      chunks.push(chunk);
      if (chunk.includes(10)) {
        try {
          finish(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          finish(null, error as Error);
        }
      }
    });
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
  });
}

async function createChannelFixture(options?: {
  clock?: ManagedKeyChannelClock;
  onAgentAssertHeld?: () => Promise<void>;
}) {
  const root = await mkdtemp(join(tmpdir(), "pirate-managed-key-channel-"));
  for (const name of ["operation", "keys", "agent", "cohort"]) {
    await mkdir(join(root, name), { mode: 0o700 });
  }
  const frame = await processIdentity(process.pid);
  assert(frame);
  const installationId = "fixture-managed-key-channel";
  const lease = await acquireOperation(
    join(root, "operation"),
    "key-channel-test",
    installationId,
    { purpose: "key-channel-time-limit" },
    frame.pidNamespace,
  );
  const agentLease: OperationLease = {
    ...lease,
    async assertHeld() {
      await lease.assertHeld();
      if (options?.onAgentAssertHeld) await options.onAgentAssertHeld();
    },
  };
  const pair = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "key-channel-test-issuer",
    spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const signingKeyFile = join(root, "keys", "issuer.der");
  await writeFile(signingKeyFile, pair.privateKey.export({ format: "der", type: "pkcs8" }), { mode: 0o600 });
  const secretKey = randomBytes(32);
  const secretKeyFile = join(root, "keys", "master");
  await writeFile(secretKeyFile, secretKey, { mode: 0o600 });
  const authenticationKey = randomBytes(32);
  const agentDirectory = join(root, "agent");
  const socket = join(agentDirectory, "agent.sock");

  const startAgent = () =>
    startManagedKeyAgent({
      socket,
      directory: agentDirectory,
      installationId,
      authenticationKey,
      lease: agentLease,
      keys: [{ ref: "master", generation: 1, path: secretKeyFile, bytes: 32 }],
      signingKeyFile,
      trust,
      permittedProfileDigests: new Set(),
      capturedRoots: [join(root, "cohort")],
      ...(options?.clock ? { clock: options.clock } : {}),
    });

  let agent = await startAgent();
  const client = await createManagedKeyClient({
    socket,
    installationId,
    authenticationKey,
    lease,
    ...(options?.clock ? { clock: options.clock } : {}),
  });

  return {
    root,
    socket,
    agentDirectory,
    installationId,
    authenticationKey,
    secretKey,
    client,
    async restartAgent() {
      await agent.close();
      await rm(socket, { force: true });
      agent = await startAgent();
    },
    async close() {
      client.dispose();
      await agent.close();
      secretKey.fill(0);
      authenticationKey.fill(0);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test(
  "exchange succeeds when the agent takes longer than 5 s but stays inside the shared limit",
  { timeout: 20_000 },
  async (t) => {
    assert.equal(MANAGED_KEY_CHANNEL_TIMEOUT_MS, 60_000);
    const virtual = createVirtualClock();
    const fixture = await createChannelFixture({
      clock: virtual.clock,
      onAgentAssertHeld: async () => {
        // Simulate a 7.5 s verification inside the agent (>5 s old limit, <60 s new limit).
        virtual.advanceBy(7_500);
      },
    });
    t.after(() => fixture.close());

    const observed = await fixture.client.withKey("master", 1, async (bytes) =>
      Buffer.from(bytes).toString("hex"),
    );
    assert.equal(observed, fixture.secretKey.toString("hex"));
    assert(
      virtual.scheduledDurations.includes(MANAGED_KEY_CHANNEL_TIMEOUT_MS),
      "client and agent must schedule the shared timeout constant",
    );
    assert.equal(virtual.pendingCount(), 0);
  },
);

test(
  "exchange fails with key_channel_timeout once the shared limit elapses",
  { timeout: 20_000 },
  async (t) => {
    const virtual = createVirtualClock();
    let agentEntered!: () => void;
    let releaseAgent!: () => void;
    const entered = new Promise<void>((resolve) => {
      agentEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });

    const fixture = await createChannelFixture({
      clock: virtual.clock,
      onAgentAssertHeld: async () => {
        agentEntered();
        await gate;
      },
    });
    t.after(async () => {
      releaseAgent();
      await fixture.close();
    });

    const pending = fixture.client.withKey("master", 1, async (bytes) =>
      Buffer.from(bytes).toString("hex"),
    );
    await entered;

    // Still inside the limit at 59,999 ms; crossing 60,000 ms triggers key_channel_timeout.
    virtual.advanceBy(MANAGED_KEY_CHANNEL_TIMEOUT_MS - 1);
    let settledEarly = false;
    void pending.then(
      () => {
        settledEarly = true;
      },
      () => {
        settledEarly = true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settledEarly, false);

    virtual.advanceBy(1);
    await assert.rejects(pending, /key_channel_timeout/);
    releaseAgent();
  },
);

test(
  "replayed nonce is refused in-session and across agent restart via used-<hash>",
  { timeout: 20_000 },
  async (t) => {
    const virtual = createVirtualClock();
    const fixture = await createChannelFixture({ clock: virtual.clock });
    t.after(() => fixture.close());

    const nonce = randomBytes(24).toString("hex");
    const request = {
      installationId: fixture.installationId,
      action: "key",
      ref: "master",
      generation: 1,
      body: null,
      nonce,
      expiresAt: virtual.clock.now() + MANAGED_KEY_CHANNEL_TIMEOUT_MS,
    };
    const packet = signPacket(fixture.authenticationKey, request);

    const first = await sendRawPacket(fixture.socket, packet);
    assert(first && first.requestNonce === nonce);
    assert.equal(
      Buffer.from(String(first.value), "base64url").toString("hex"),
      fixture.secretKey.toString("hex"),
    );
    await access(join(fixture.agentDirectory, "used-" + hash(nonce) + ".json"));

    // Replay within the same agent session while still inside the 60 s window.
    virtual.advanceBy(1_000);
    const inSessionReplay = await sendRawPacket(fixture.socket, packet);
    assert.equal(inSessionReplay, null);

    // Replay after an agent restart against the same directory (persisted used-<hash>).
    await fixture.restartAgent();
    const acrossRestartReplay = await sendRawPacket(fixture.socket, packet);
    assert.equal(acrossRestartReplay, null);
  },
);

test(
  "request with expiresAt beyond the agent bound or already expired is refused",
  { timeout: 20_000 },
  async (t) => {
    const virtual = createVirtualClock();
    const fixture = await createChannelFixture({ clock: virtual.clock });
    t.after(() => fixture.close());

    const tooFarNonce = randomBytes(24).toString("hex");
    const tooFar = signPacket(fixture.authenticationKey, {
      installationId: fixture.installationId,
      action: "key",
      ref: "master",
      generation: 1,
      body: null,
      nonce: tooFarNonce,
      expiresAt: virtual.clock.now() + MANAGED_KEY_CHANNEL_TIMEOUT_MS + 1,
    });
    assert.equal(await sendRawPacket(fixture.socket, tooFar), null);
    await assert.rejects(
      access(join(fixture.agentDirectory, "used-" + hash(tooFarNonce) + ".json")),
      { code: "ENOENT" },
    );

    const expiredNonce = randomBytes(24).toString("hex");
    const expired = signPacket(fixture.authenticationKey, {
      installationId: fixture.installationId,
      action: "key",
      ref: "master",
      generation: 1,
      body: null,
      nonce: expiredNonce,
      expiresAt: virtual.clock.now() - 1,
    });
    assert.equal(await sendRawPacket(fixture.socket, expired), null);
    await assert.rejects(
      access(join(fixture.agentDirectory, "used-" + hash(expiredNonce) + ".json")),
      { code: "ENOENT" },
    );

    const exactBoundNonce = randomBytes(24).toString("hex");
    const exactBound = signPacket(fixture.authenticationKey, {
      installationId: fixture.installationId,
      action: "key",
      ref: "master",
      generation: 1,
      body: null,
      nonce: exactBoundNonce,
      expiresAt: virtual.clock.now() + MANAGED_KEY_CHANNEL_TIMEOUT_MS,
    });
    const accepted = await sendRawPacket(fixture.socket, exactBound);
    assert(accepted && accepted.requestNonce === exactBoundNonce);
    await access(join(fixture.agentDirectory, "used-" + hash(exactBoundNonce) + ".json"));
  },
);
