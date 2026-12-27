// The signed release fixture supplies the test application, original plan
// and loopback chain. Model socket activation and Bee, not the launcher.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { privateKeyToAccount } from "viem/accounts";
import { startPrivateLivePeer } from "../../deploy/bee-writer/private-live-peer.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import type { SignedRecord } from "../../deploy/linux/installed-records.ts";
import { runWeb2Native, type Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import { applyWeb2LiveToGraph } from "../../deploy/linux/web2-live-release.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";

export async function playbackOutage(t: TestContext, path: string, config: Web2LaunchConfiguration,
  sign: <T>(body: T) => SignedRecord<T>) {
  const runtime = config.privateRuntimeDirectory, folder = join(runtime, "private-live");
  const release = config.release.body, state = dirname(path);
  const feedKeyFile = join(state, "feed"), nodeAuthTokenFile = join(state, "writer");
  const feed = ("0x" + "51".repeat(32)) as `0x${string}`, writer = "d".repeat(64);
  await writeFile(feedKeyFile, feed, { mode: 0o600 });
  await writeFile(nodeAuthTokenFile, writer, { mode: 0o600 });
  const piece = "whole disposable piece", probeReference = "c".repeat(64);
  const feedOwner = privateKeyToAccount(feed).address.toLowerCase();
  const nodeUrl = "https://writer.invalid", gatewayUrl = "https://gateway.invalid";
  const paidOwner = "0x" + "3".repeat(40), hostWallet = "0x" + "4".repeat(40);
  const gnosisRpcUrls = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const { graph } = applyWeb2LiveToGraph({ ...release.graph, socket: join(runtime, "control.sock"),
    allowedOrigins: [nodeUrl, ...gnosisRpcUrls] }, {
    schema: "pirate.web2-live-policy/1", enabled: true, nodeAuthTokenFile, feedKeyFile, paidOwner,
    hostWallet, swarmNodeUrl: nodeUrl, swarmGatewayUrl: gatewayUrl, gnosisRpcUrls,
    privateWriter: { serviceIP: "192.0.2.9", serviceHash: hash(writer), playbackHash: hash("a".repeat(64)),
      feedOwner, probeReference, probeSha256: hash(piece) },
  });
  const selected = { ...release, graph };
  const applicationRelease = sign(web2ApplicationReleaseBody(selected));
  await writeFile(path, JSON.stringify({ ...config, release: sign(selected), applicationRelease }));
  const original = join(state, "web2-original.json");
  const record = JSON.parse(await readFile(original, "utf8"));
  const originalDigest = nativeDigest({ schema: "pirate.web2-native-application-original/1", record,
    release: applicationRelease, trust: config.trust, durableScope: graph.durableScope });
  const retained = async () => Promise.all([path, original, config.currentAdmissionFile, feedKeyFile, nodeAuthTokenFile]
    .map(async file => hash(await readFile(file))));
  const before = await retained();

  // A distinct process lets the launcher's exit status and cleanup speak for themselves.
  async function launch() {
    const seen = new Set(await readdir(runtime));
    const child = spawn(process.execPath, ["deploy/linux/web2-launch.ts", path], { timeout: 15000 });
    let log = "";
    child.stderr.on("data", data => { log += data; });
    const done = once(child, "close").then(([code, signal]) => {
      assert(!log.includes(writer) && !log.includes(feed));
      assert.equal(signal, null);
      return code;
    });
    const boot = async () => {
      const names = (await readdir(runtime)).filter(n => n.startsWith("boot-") && !seen.has(n));
      assert(names.length <= 1);
      return names[0] ? join(runtime, names[0]) : undefined;
    };
    return { child, done, boot, failure: () => log.split("\n").find(line => line.includes("web2-launch-failed")) };
  }
  // Public diagnostics intentionally redact these failures. Check the
  // rejection from the same launcher and the actual phase readbacks.
  async function refused(reason: RegExp) {
    const seen = new Set(await readdir(runtime));
    await assert.rejects(runWeb2Native(path), reason);
    const added = (await readdir(runtime)).filter(name => name.startsWith("boot-") && !seen.has(name));
    assert.equal(added.length, 1);
    const files = await readdir(join(runtime, added[0]!));
    assert(files.includes("initialize-readback.json") && !files.includes("serve-readback.json"));
  }
  await writeFile(nodeAuthTokenFile, "e".repeat(64));
  await refused(/private_live_custody_changed/);
  await writeFile(nodeAuthTokenFile, writer);
  await assert.rejects(lstat(join(runtime, "private-live.sock")), { code: "ENOENT" });
  await refused(/private_live_peer_lost/);
  t.diagnostic("Changed writer custody and missing reader both prevented serve.");

  let mode: "stall" | "wrong" | "healthy" = "stall";
  const reads: string[] = [], boots: string[] = [];
  let control: Socket | undefined, peer: Awaited<ReturnType<typeof startPrivateLivePeer>> | undefined;
  const supervisor = createServer(socket => {
    assert(!control);
    control = socket;
    socket.on("error", () => socket.destroy());
    socket.write(boots.at(-1)!);
  });
  await once(supervisor.listen(join(runtime, "private-live.sock")), "listening");
  async function reset() {
    control?.destroy();
    control = undefined;
    await peer?.close();
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { mode: 0o700 });
    const bootId = randomBytes(32).toString("hex");
    boots.push(bootId);
    const raw = JSON.stringify({ bootId, generation: 1, originalDigest, feedOwner: feedOwner.slice(2),
      hostInstallationId: graph.installationId, durableScope: graph.durableScope, nodeUrl, gatewayUrl, paidOwner, hostWallet });
    peer = await startPrivateLivePeer(folder, raw, async (url, signal) => {
      assert.equal(url, "/bzz/" + probeReference + "/");
      reads.push(bootId);
      if (mode === "stall") await once(signal, "abort");
      return new Response(mode === "healthy" ? piece : piece.slice(1));
    });
    await writeFile(join(folder, "reader.json"), raw, { mode: 0o600 });
  }
  const probe = (socketPath: string) => new Promise<string>((resolve, reject) => {
    get({ socketPath, agent: false, signal: AbortSignal.timeout(2000) }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; }).once("end", () => resolve(JSON.parse(text).bootId));
    }).once("error", reject);
  });
  try {
    for (mode of ["stall", "wrong"] as const) {
      await reset();
      await refused(mode === "stall" ? /private_live_probe_refused/ : /private_live_probe_changed/);
      assert.deepEqual(reads, boots);
      t.diagnostic(mode + " on the whole-piece GET prevented serve.");
    }
    mode = "healthy";
    for (const loseReader of [true, false]) {
      await reset();
      const run = await launch();
      const ready = async () => {
        for (let i = 0; i < 400; i++) {
          const dir = await run.boot();
          if (dir && (await readdir(dir)).includes("serve-readback.json")) return join(dir, "serve.sock");
          await delay(25);
        }
        assert.fail("no serve readback");
      };
      try {
        const socket = await Promise.race([ready(), run.done.then(() => assert.fail(run.failure() ?? "early exit"))]);
        assert.equal(await probe(socket), boots.at(-1));
        assert.deepEqual(reads, boots);
        assert.equal(new Set(boots).size, boots.length);
        if (loseReader) control!.destroy();
        else run.child.kill("SIGTERM");
        assert.equal(await run.done, loseReader ? 1 : 0);
        await assert.rejects(probe(socket), (error: NodeJS.ErrnoException) => ["ENOENT", "ECONNREFUSED"].includes(error.code!));
        t.diagnostic(loseReader ? "Reader loss ended the answering application." : "Restart read a fresh piece and stopped cleanly.");
      } finally {
        if (run.child.exitCode === null) run.child.kill("SIGTERM");
      }
    }
    assert.deepEqual(await retained(), before);
  } finally {
    control?.destroy();
    await peer?.close();
    supervisor.close();
  }
}
