import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { access, chmod, link, lstat, mkdir, mkdtemp, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOperation,
  hash,
  processIdentity,
  type OperationLease,
} from "../deploy/linux/backend-state.ts";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import { SPEECH_UNSENT_HEADER } from "../packages/alignment/speech-proxy.ts";
import { verifyRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import {
  createManagedKeyClient,
  MANAGED_KEY_AGENT_STOP_MS,
  MANAGED_KEY_CHANNEL_TIMEOUT_MS,
  startManagedKeyAgent,
  waitForKeyService,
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

function signResponse(key: Uint8Array, body: Record<string, unknown>) {
  return { ...body, mac: signPacket(key, body).mac };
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

  const startAgent = (changes: Partial<Parameters<typeof startManagedKeyAgent>[0]> = {}) =>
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
      ...changes,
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
    lease,
    trust,
    stopAgent: () => agent.close(),
    async startAgent(changes?: Parameters<typeof startAgent>[0]) {
      agent = await startAgent(changes);
    },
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
    let agentFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      agentFinished = resolve;
    });

    // The agent checks its lease once before it records the nonce, and again
    // after its last file access.
    let checks = 0;
    const fixture = await createChannelFixture({
      clock: virtual.clock,
      onAgentAssertHeld: async () => {
        if (++checks === 2) return agentFinished();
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
    // The client has given up, but the agent still finishes this request, and
    // closing the agent does not wait for it. Removing its folder must.
    releaseAgent();
    await finished;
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
  "the agent keeps answering after 10,000 requests, and no number that is still valid works twice",
  { timeout: 300_000 },
  async (t) => {
    const virtual = createVirtualClock();
    const fixture = await createChannelFixture({ clock: virtual.clock });
    t.after(() => fixture.close());
    const request = () => signPacket(fixture.authenticationKey, {
      installationId: fixture.installationId,
      action: "key",
      ref: "master",
      generation: 1,
      body: null,
      nonce: randomBytes(24).toString("hex"),
      expiresAt: virtual.clock.now() + MANAGED_KEY_CHANNEL_TIMEOUT_MS,
    });
    const served = async (packet: ReturnType<typeof request>) =>
      (await sendRawPacket(fixture.socket, packet))?.requestNonce === packet.request.nonce;
    const serveMany = async (count: number) => {
      const packets = Array.from({ length: count }, request);
      for (let from = 0; from < count; from += 50) {
        const answers = await Promise.all(packets.slice(from, from + 50).map(served));
        assert(answers.every(Boolean), `a request after ${from} was refused`);
      }
      return packets;
    };

    const early = await serveMany(5_000);
    virtual.advanceBy(MANAGED_KEY_CHANNEL_TIMEOUT_MS / 2);
    const late = await serveMany(5_000);

    // The early numbers are valid up to and including this moment, so all
    // 10,000 still count.
    virtual.advanceBy(MANAGED_KEY_CHANNEL_TIMEOUT_MS / 2);
    assert.equal(await served(request()), false);
    assert.equal(await served(early[0]!), false);

    // One moment later the early ones have expired and make room.
    virtual.advanceBy(1);
    assert.equal(await served(request()), true);
    await serveMany(100);
    for (const packet of [early[0]!, early.at(-1)!, late[0]!, late.at(-1)!])
      assert.equal(await served(packet), false);

    await fixture.restartAgent();
    assert(Number(late[0]!.request.expiresAt) > virtual.clock.now());
    for (const packet of [early[0]!, late[0]!, late.at(-1)!])
      assert.equal(await served(packet), false);
    assert.equal(await served(request()), true);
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

/** A client as the installed web service opens it, beside the fixture's pinned
 * client. `read` returns the served key, so equality proves the real agent. */
async function reattachFixture(t: TestContext) {
  const f = await createChannelFixture();
  t.after(() => f.close());
  const client = await createManagedKeyClient({
    socket: f.socket, installationId: f.installationId, authenticationKey: f.authenticationKey,
    lease: f.lease, reattach: { trust: f.trust },
  });
  t.after(() => client.dispose());
  const read = () => client.withKey("master", 1, async (bytes) => Buffer.from(bytes).toString("hex"));
  const expected = f.secretKey.toString("hex");
  const exchanges = async () => (await readdir(f.agentDirectory)).filter((name) => name.startsWith("used-")).length;
  assert.equal(await read(), expected);
  assert.equal(await exchanges(), 1, "an unchanged agent needs no attachment");
  return { ...f, client, pinned: f.client, read, expected, exchanges };
}

test("a running client reattaches to each restarted agent after one shared proof", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  for (let restart = 0; restart < 3; restart++) {
    await f.stopAgent();
    // No agent: the request fails here and the client stays usable.
    await assert.rejects(f.read(), { code: "ENOENT" });
    await f.startAgent();
    const before = await f.exchanges();
    assert.deepEqual(await Promise.all([f.read(), f.read(), f.read()]), Array(3).fill(f.expected));
    assert.equal(await f.exchanges() - before, 4, "one attachment and three requests");
    assert.equal(await f.read(), f.expected);
    assert.equal(await f.exchanges() - before, 5, "the proof is not repeated");
  }
  f.client.dispose();
  await assert.rejects(f.read());
});

// Ways to fail: the caller takes a refusal for a key service that is away and
// repeats it; the log or the answer has a path or a key; a request that did not
// prove itself learns why it was refused.
test("a refusal keeps its code for the caller and the log, and is not repeated", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (text: unknown) => { lines.push(String(text)); return true; });
  const logged = () => lines.splice(0).filter((line) => line.includes("key_service_refused")).map((line) => JSON.parse(line));
  let asked = 0;
  await assert.rejects(waitForKeyService(() => { asked++; return f.client.withKey("other", 1, async () => {}); }, () => false),
    { code: "key_ref_denied", status: 409 });
  assert.equal(asked, 1);
  const line = { level: "error", event: "key_service_refused", action: "key" };
  assert.deepEqual(logged(), [{ ...line, ref: "other", code: "key_ref_denied" }]);

  // A fault of the system has no code of ours. The log names its kind, without the path.
  await rm(join(f.agentDirectory, "../keys/master"));
  await assert.rejects(f.read(), { message: "key_channel_incomplete" });
  assert.deepEqual(logged(), [{ ...line, ref: "master", code: "ENOENT" }]);

  await f.stopAgent();
  await f.startAgent({ authenticationKey: randomBytes(32) });
  await assert.rejects(f.read(), { message: "key_channel_incomplete" });
  assert.deepEqual(logged(), []);
});

test("a recording waits for a key service that restarts, and is sent once", { timeout: 60_000 }, async (t) => {
  const f = await reattachFixture(t);
  let sent = 0, answer = async () => Response.json({ text: "heard" });
  const speech = communitySpeechService({
    vault: { useApiKey: (use) => f.client.withKey("master", 1, async () => use("fixture-key")) },
    send: async () => { sent++; return answer(); },
  });
  const ask = () => speech(new Request("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", body: "sound" }));

  await f.stopAgent();
  const waiting = ask();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(sent, 0);
  await rm(f.socket, { force: true });
  await f.startAgent();
  assert.deepEqual(await (await waiting).json(), { text: "heard" });
  assert.equal(sent, 1);

  // The same error after the recording went out: the provider may have it.
  answer = async () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); };
  const lost = await ask();
  assert.equal(sent, 2);
  assert.equal(lost.status, 503);
  assert.equal(lost.headers.get(SPEECH_UNSENT_HEADER), null);

  // The wait ends, and the answer says that nothing was sent.
  await f.stopAgent();
  const given = await ask();
  assert.equal(given.headers.get(SPEECH_UNSENT_HEADER), "true");
  assert.equal(sent, 2);

  // The next ones do not wait in turn while the key service stays away.
  const began = performance.now();
  for (let i = 0; i < 3; i++) assert.equal((await ask()).headers.get(SPEECH_UNSENT_HEADER), "true");
  assert(performance.now() - began < 3_000, "a later recording waited again");
  assert.equal(sent, 2);

  // It answers again, unseen by any recording. The next restart is waited for.
  answer = async () => Response.json({ text: "heard" });
  await rm(f.socket, { force: true });
  await f.startAgent();
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  await f.stopAgent();
  const again = ask();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await rm(f.socket, { force: true });
  await f.startAgent();
  assert.deepEqual(await (await again).json(), { text: "heard" });
  assert.equal(sent, 3);
});

test("files of long expired numbers are removed, and nothing else", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  await f.stopAgent();
  await rm(f.socket, { force: true });
  const file = (text: string) => join(f.agentDirectory, text), old = "used-" + hash("old") + ".json",
    recent = "used-" + hash("recent") + ".json", other = "kept.json";
  for (const [name, hours] of [[old, 25], [recent, 23], [other, 1_000]] as const) {
    await writeFile(file(name), "{}", { mode: 0o600 });
    const time = Date.now() / 1000 - hours * 3600;
    await utimes(file(name), time, time);
  }
  const before = await readdir(f.agentDirectory);
  await f.startAgent();
  assert.equal(await f.read(), f.expected);
  await f.stopAgent();
  const after = await readdir(f.agentDirectory);
  assert.deepEqual(before.filter((name) => !after.includes(name)), [old]);
});

test("a client without reattachment still refuses a replaced socket", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  // A second name keeps the old inode, so the replacement cannot reuse its number.
  await link(f.socket, join(f.agentDirectory, "held.sock"));
  await f.stopAgent();
  await f.startAgent();
  await assert.rejects(
    f.pinned.withKey("master", 1, async () => {}), /key_agent_changed/);
  assert.equal(await f.read(), f.expected);
});

test("reattachment refuses an agent with another key, installation or issuer, then accepts the real one", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const cases: Array<[Parameters<typeof f.startAgent>[0], RegExp]> = [
    [{ authenticationKey: randomBytes(32) }, /key_channel_incomplete/],
    [{ installationId: "another-installation" }, /key_channel_incomplete/],
    [{ trust: { ...f.trust, spki: other } }, /key_agent_changed/],
  ];
  for (const [changes, refusal] of cases) {
    await f.stopAgent();
    await f.startAgent(changes);
    await assert.rejects(f.read(), refusal);
    await assert.rejects(f.read(), refusal, "a refusal is never remembered as attached");
  }
  await f.stopAgent();
  await f.startAgent();
  assert.equal(await f.read(), f.expected);
});

test("an impostor socket sees only the attachment request and cannot answer it", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  await f.stopAgent();
  const seen: string[] = [];
  const impostor = createServer((peer) => {
    peer.on("error", () => {});
    peer.once("data", (bytes) => {
      const { request } = JSON.parse(bytes.toString("utf8"));
      seen.push(request.action);
      const body = { requestNonce: request.nonce, installationId: request.installationId, expiresAt: request.expiresAt,
        value: { schema: "pirate.managed-key-attachment/1", installationId: f.installationId } };
      peer.end(JSON.stringify(signResponse(randomBytes(32), body)) + "\n");
    });
  });
  await new Promise<void>((resolve) => impostor.listen(f.socket, resolve));
  await chmod(f.socket, 0o600);
  await assert.rejects(f.read(), /key_agent_authentication_failed/);
  assert.deepEqual(seen, ["attach"]);
  await new Promise<void>((resolve) => impostor.close(() => resolve()));
  await f.startAgent();
  assert.equal(await f.read(), f.expected);
});

test("reattachment refuses wrong mode, owner, type, link and directory before connecting", { timeout: 20_000 }, async (t) => {
  const f = await reattachFixture(t);
  await f.restartAgent();
  const before = await f.exchanges();
  const refused = async (what: string) => {
    await assert.rejects(f.read(), /key_agent_changed|backend_private_directory_required/, what);
    assert.equal(await f.exchanges(), before, what);
  };
  for (const mode of [0o660, 0o606, 0o777]) {
    await chmod(f.socket, mode);
    await refused("mode " + mode.toString(8));
  }
  await chmod(f.socket, 0o600);

  // Another owner needs root to create, so shift this process's own uid.
  const foreign = await createManagedKeyClient({
    socket: f.socket, installationId: f.installationId, authenticationKey: f.authenticationKey,
    lease: { ...f.lease, assertHeld: async () => {} }, reattach: { trust: f.trust },
  });
  const getuid = process.getuid!, uid = getuid();
  process.getuid = () => uid + 1;
  try {
    await assert.rejects(foreign.withKey("master", 1, async () => {}), /key_agent_changed/);
  } finally {
    process.getuid = getuid;
  }
  foreign.dispose();
  assert.equal(await f.exchanges(), before);

  await chmod(f.agentDirectory, 0o755);
  await refused("directory open to others");
  await chmod(f.agentDirectory, 0o700);

  const moved = join(f.root, "moved.sock");
  await rename(f.socket, moved);
  await symlink(moved, f.socket);
  await refused("symbolic link to the real socket");
  await rm(f.socket);
  await writeFile(f.socket, "", { mode: 0o600 });
  await refused("regular file");
  await rm(f.socket);

  // The real agent's socket, presented from a different directory.
  const original = f.agentDirectory + ".original";
  await rename(f.agentDirectory, original);
  await mkdir(f.agentDirectory, { mode: 0o700 });
  await rename(moved, f.socket);
  assert((await lstat(f.socket)).isSocket());
  await assert.rejects(f.read(), /key_agent_changed/);
  assert.equal(await f.exchanges(), 0);
  await rename(f.socket, join(original, "agent.sock"));
  await rm(f.agentDirectory, { recursive: true });
  await rename(original, f.agentDirectory);
  assert.equal(await f.read(), f.expected);
});

test("the attachment request reveals no key and accepts no other form", { timeout: 20_000 }, async (t) => {
  const f = await createChannelFixture();
  t.after(() => f.close());
  const request = (changes: object) => signPacket(f.authenticationKey, {
    installationId: f.installationId, action: "attach", ref: "agent", generation: 1, body: null,
    nonce: randomBytes(24).toString("hex"), expiresAt: Date.now() + 30_000, ...changes,
  });
  const reply = await sendRawPacket(f.socket, request({}));
  assert.deepEqual(reply?.value, {
    schema: "pirate.managed-key-attachment/1", installationId: f.installationId,
    issuerDigest: hash(Buffer.from(f.trust.spki, "base64")),
  });
  for (const changes of [{ ref: "master" }, { generation: 2 }, { body: {} }]) {
    const other = await sendRawPacket(f.socket, request(changes));
    assert.deepEqual(other?.refused, { code: "key_agent_request_denied", status: 409 });
    assert.equal(other?.value, undefined);
  }
});

// Ways a stop could go wrong, each covered below or in web2-host-agent.test.ts:
//  1. close() returns while a request still signs or writes.
//  2. A request that arrives during the stop is served.
//  3. A request that does not end holds the stop for ever.
//  4. A request aborted at the limit signs, writes or answers afterwards.
//  5. close() succeeds, so that custody is released, while a request still runs.
//  6. The stop outlasts the time that systemd allows.
async function slowSigning(t: TestContext) {
  const virtual = createVirtualClock();
  const f = await createChannelFixture({ clock: virtual.clock });
  const directory = join(f.root, "signing");
  await mkdir(directory, { mode: 0o700 });
  let entered!: () => void, release!: () => void;
  const signing = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const pins = { hostFingerprint: "host", releaseArtifactDigest: "0x" + "11".repeat(32), targetDigest: "22".repeat(32) };
  await f.stopAgent();
  await f.startAgent({ web2Signing: {
    directory, admissions: [{ purpose: "host-admission", generation: 1, ...pins }],
    beforeSign: async () => { entered(); await gate; },
  } });
  const client = await createManagedKeyClient({ socket: f.socket, installationId: f.installationId,
    authenticationKey: f.authenticationKey, lease: f.lease, web2SigningDirectory: directory, clock: virtual.clock });
  t.after(async () => {
    release();
    client.dispose();
    await f.close();
  });
  const body = { schema: "pirate.linux-web2-host-admission/1", installationId: f.installationId, directoryInstallationId: "d",
    communityId: "c", generation: 1, issuedAt: 1, expiresAt: 2, ...pins, draftDigest: "d", revokedPlanIds: [] };
  const signed = client.signWeb2Record({ purpose: "host-admission", generation: 1, body });
  signed.catch(() => {});
  await signing;
  const turns = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const stop = () => {
    const state = { outcome: "waiting", done: f.stopAgent() };
    state.done.then(() => { state.outcome = "stopped"; }, (error) => { state.outcome = error.message; });
    return state;
  };
  return { ...f, body, client, directory, release, signed, stop, turns, virtual,
    records: async () => (await readdir(directory)).filter((name) => !name.startsWith("web2-intent-")),
    used: async () => (await readdir(f.agentDirectory)).filter((name) => name.startsWith("used-")).length };
}

test("a stop lets a slow signing finish and serves nothing new", { timeout: 20_000 }, async (t) => {
  const f = await slowSigning(t);
  // This one is connected before the stop and has not asked for anything yet.
  const early = connect(f.socket);
  await new Promise<void>((resolve) => early.once("connect", resolve));
  await f.turns();
  const answers: Buffer[] = [];
  early.on("data", (chunk) => answers.push(chunk));
  early.on("error", () => {});
  const dropped = new Promise<void>((resolve) => early.once("close", () => resolve()));
  const used = await f.used();

  const stop = f.stop();
  early.write(JSON.stringify(signPacket(f.authenticationKey, { installationId: f.installationId, action: "key", ref: "master",
    generation: 1, body: null, nonce: randomBytes(24).toString("hex"), expiresAt: f.virtual.clock.now() + 1_000 })) + "\n");
  await dropped;
  await assert.rejects(f.client.withKey("master", 1, async () => {}));
  assert.deepEqual(answers, []);
  assert.equal(await f.used(), used);
  f.virtual.advanceBy(MANAGED_KEY_AGENT_STOP_MS.finish - 1);
  await f.turns();
  assert.equal(stop.outcome, "waiting");

  f.release();
  assert.deepEqual(verifyRecord(await f.signed as SignedRecord<typeof f.body>, f.trust), f.body);
  await stop.done;
  assert.equal((await f.records()).length, 1);
  assert.equal(f.virtual.pendingCount(), 0);
});

test("a signing aborted at the limit of a stop leaves no signature behind", { timeout: 20_000 }, async (t) => {
  const f = await slowSigning(t);
  const stop = f.stop();
  await f.turns();
  f.virtual.advanceBy(MANAGED_KEY_AGENT_STOP_MS.finish);
  await assert.rejects(f.signed, /key_channel_/);
  await f.turns();
  // Aborted, but still running: custody must not be released yet.
  assert.equal(stop.outcome, "waiting");
  f.release();
  await stop.done;
  assert.deepEqual(await f.records(), []);
});

test("a stop fails in time if a request never ends, and that request can sign nothing later", { timeout: 20_000 }, async (t) => {
  const { finish, abort } = MANAGED_KEY_AGENT_STOP_MS;
  // The unit sets no limit of its own, so the one of systemd applies.
  assert(finish + abort <= 60_000);
  const f = await slowSigning(t);
  const stop = f.stop();
  await f.turns();
  f.virtual.advanceBy(finish);
  await f.turns();
  f.virtual.advanceBy(abort);
  await assert.rejects(stop.done, /key_agent_stop_incomplete/);
  f.release();
  // A second attempt waits for that request, and then it is safe.
  await f.stopAgent();
  assert.deepEqual(await f.records(), []);
});
