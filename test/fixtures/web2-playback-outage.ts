// The signed release fixture supplies the test application, original plan
// and loopback chain. Model socket activation and Bee, not the launcher.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { simulatedAuthor, simulatedRight } from "./linux-native-live-author.ts";
import { registerHooks } from "node:module";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { get, request } from "node:http";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { privateKeyToAccount } from "viem/accounts";
import { startPrivateLivePeer } from "../../deploy/bee-writer/private-live-peer.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import type { SignedRecord } from "../../deploy/linux/installed-records.ts";
import { type Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import { applyWeb2LiveToGraph } from "../../deploy/linux/web2-live-release.ts";
import { hashJson } from "../../packages/community/common.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";

export async function playbackOutage(t: TestContext, path: string, config: Web2LaunchConfiguration,
  sign: <T>(body: T) => SignedRecord<T>, scenario: "playback" | "replacement" | "custody" | "during" | 56 | 67 | 68) {
  const runtime = config.privateRuntimeDirectory, folder = join(runtime, "private-live");
  const release = config.release.body, state = dirname(path);
  const feedKeyFile = join(state, "feed"), authorFile = join(state, "writer");
  const feed = ("0x" + "51".repeat(32)) as `0x${string}`, writer = simulatedRight;
  await writeFile(feedKeyFile, feed, { mode: 0o600 });
  await writeFile(authorFile, writer, { mode: 0o600 });
  const piece = "whole disposable piece", probeReference = "c".repeat(64);
  const feedOwner = privateKeyToAccount(feed).address.toLowerCase();
  const nodeUrl = "https://writer.invalid", gatewayUrl = "https://gateway.invalid";
  const paidOwner = "0x" + "3".repeat(40), hostWallet = "0x" + "4".repeat(40);
  const gnosisRpcUrls = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const { graph } = applyWeb2LiveToGraph({ ...release.graph, socket: join(runtime, "control.sock"),
    allowedOrigins: [nodeUrl, ...gnosisRpcUrls] }, {
    schema: "pirate.web2-live-policy/1", enabled: true, feedKeyFile, paidOwner,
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
  const retained = async () => Promise.all([path, original, config.currentAdmissionFile, feedKeyFile, authorFile]
    .map(async file => hash(await readFile(file))));
  const before = await retained();

  const identity = { generation: 1, originalDigest, feedOwner: feedOwner.slice(2),
    hostInstallationId: graph.installationId, durableScope: graph.durableScope, nodeUrl, gatewayUrl, paidOwner, hostWallet };
  const endpoint = join(runtime, "activation.sock");
  const activation = await simulatedAuthor(endpoint, authorFile, identity, async () => { throw Error("unexpected operation"); });
  t.after(activation.close);
  // Register before linking any product module. The frozen self-import can
  // evaluate the CLI before the preload body runs under native stripping.
  const cli = new URL("../../deploy/linux/web2-launch.ts", import.meta.url).href;
  const connector = new URL("./private-live-author-launcher.ts", cli).href;
  const activationModule = `
    import { connect } from "node:net";
    export * from ${JSON.stringify(connector)};
    export async function connectAuthor(id) {
      if (id !== ${JSON.stringify(graph.installationId)}) throw Error("unexpected installation");
      return { socket: connect(${JSON.stringify(endpoint)}), check: async () => {} };
    }
  `;
  const preload = "data:text/javascript," + encodeURIComponent(`
    import { registerHooks } from "node:module";
    const source = code => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) });
    const connector = ${JSON.stringify(connector)};
    registerHooks({ resolve(name, context, next) {
      if (context.parentURL === connector) {
        if (name === "node:fs/promises") return source(
          'export * from "node:fs/promises"; export function realpath() { throw Error("installed lookup forbidden") }');
        if (name === "node:net") return source(
          'export * from "node:net"; export function connect() { throw Error("installed connection forbidden") }');
      }
      const result = next(name, context);
      if (context.parentURL === ${JSON.stringify(cli)} && name === "./private-live-author-launcher.ts" &&
          result.url === connector) return source(${JSON.stringify(activationModule)});
      return result;
    } });
  `);
  // A distinct process lets the launcher's exit status and cleanup speak for themselves.
  async function launch() {
    const seen = new Set(await readdir(runtime));
    const child = spawn(process.execPath, ["--import", preload, "deploy/linux/web2-launch.ts", path], { timeout: 45000 });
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
    const hooks = fixtureActivation(endpoint);
    try {
      const source = "../../deploy/linux/web2-launch.ts?fixture=" + randomBytes(8).toString("hex");
      const { runWeb2Native } = await import(source);
      await assert.rejects(runWeb2Native(path), reason);
    } finally { hooks.deregister(); }
    const added = (await readdir(runtime)).filter(name => name.startsWith("boot-") && !seen.has(name));
    assert.equal(added.length, 1);
    const files = await readdir(join(runtime, added[0]!));
    assert(files.includes("initialize-readback.json") && !files.includes("serve-readback.json"));
  }
  if (scenario === 68) return refused(/private_live_runtime_path/);
  if (scenario === "playback") {
    // The site's own feed key decides its start. The author's right does not.
    await writeFile(feedKeyFile, "0x" + "52".repeat(32));
    await refused(/private_live_custody_changed/);
    await writeFile(feedKeyFile, feed);
    await assert.rejects(lstat(join(runtime, "private-live.sock")), { code: "ENOENT" });
    await writeFile(authorFile, "e".repeat(64));
    t.diagnostic("A changed feed key prevented serve.");
  }

  const media = "/bzz/" + "a".repeat(64) + "/", check = "/pirate-writer/identity";
  const pointer = "/feeds/" + identity.feedOwner + "/" + "b".repeat(64);
  const finish = Promise.withResolvers<void>();
  let waiting = false;
  const reads: string[] = [], boots: string[] = [];
  let control: Socket | undefined, peer: Awaited<ReturnType<typeof startPrivateLivePeer>> | undefined;
  let offer: string | undefined, partial = false, failed = false, pending = 0;
  const supervisor = createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (!offer || control) return socket.destroy();
    control = socket;
    socket.once("close", () => { control = undefined; });
    socket.write(offer);
    offer = undefined;
  });
  async function until(condition: () => boolean | Promise<boolean>, reason: string) {
    for (let i = 0; i < 400; i++) {
      if (await condition()) return;
      await delay(25);
    }
    assert.fail(reason);
  }
  async function supply(mode: "stall" | "wrong" | "healthy") {
    await until(() => !control, "previous reader still connected");
    await peer?.close();
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { mode: 0o700 });
    const bootId = randomBytes(32).toString("hex");
    boots.push(bootId);
    const raw = JSON.stringify({ ...identity, bootId });
    peer = await startPrivateLivePeer(folder, raw, async (url, signal) => {
      if (url === pointer) return new Response(media, { headers: {
        "swarm-feed-index": "0000000000000001", "swarm-feed-index-next": "0000000000000002",
      } });
      if (url === "/chunks/" + probeReference) return new Response(null, { status: 404 });
      if (url === media) {
        if (waiting) {
          pending++;
          await finish.promise;
        }
        if (failed) return new Response(null, { status: 503 });
        if (partial) return new Response(new ReadableStream({
          start(controller) {
            pending++;
            controller.enqueue(new TextEncoder().encode("unfinished"));
            signal.addEventListener("abort", () => controller.error(), { once: true });
          },
        }));
        return new Response(bootId);
      }
      assert.equal(url, "/bzz/" + probeReference + "/");
      reads.push(bootId);
      if (mode === "stall") await once(signal, "abort");
      return new Response(mode === "healthy" ? piece : piece.slice(1));
    });
    await writeFile(join(folder, "reader.json"), raw, { mode: 0o600 });
    offer = bootId;
    await until(() => reads.includes(bootId), "missing fresh whole-piece GET for " + mode);
    return bootId;
  }
  const site = (socketPath: string) => new Promise<{ bootId: string; address: string }>((resolve, reject) => {
    get({ socketPath, path: "/fixture-binding", agent: false, signal: AbortSignal.timeout(2000) }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; }).once("end", () => resolve(JSON.parse(text)));
    }).once("error", reject);
  });
  let previous = "";
  try {
    for (const restart of scenario === "playback" ? [false, true] : [false]) {
      const run = await launch();
      try {
        let socket = "";
        const ready = until(async () => {
          if (run.child.exitCode !== null) assert.fail(run.failure() ?? "early exit before ordinary readiness");
          const dir = await run.boot();
          if (!dir || !(await readdir(dir)).includes("serve-readback.json")) return false;
          socket = join(dir, "serve.sock");
          return true;
        }, "no serve readback");
        await ready;
        const app = await site(socket);
        assert.match(app.bootId, /^[a-f0-9]{64}$/);
        assert.notEqual(app.bootId, previous);
        previous = app.bootId;
        assert(app.address.startsWith(dirname(socket) + "/") && !app.address.split("/").includes(".."));
        const endpoint = await lstat(app.address);
        assert(endpoint.isSocket() && endpoint.uid === process.getuid!() && (endpoint.mode & 0o777) === 0o600);
        assert(Buffer.byteLength(app.address) <= 107);
        if (typeof scenario === "number") assert.equal(app.address, join(dirname(socket), "live.sock"));
        const lifetime = hashJson({ ...identity, bootId: app.bootId });
        const read = (method = "HEAD", path = check) => new Promise<{ status: number; body: string; id?: string; reader?: string }>((resolve, reject) => {
          request({ socketPath: app.address, method, path, headers: { host: new URL(nodeUrl).host },
            agent: false, signal: AbortSignal.timeout(6000) }, res => {
            let body = "";
            res.on("data", chunk => { body += chunk; }).on("error", reject).once("end", () => {
              resolve({ status: res.statusCode!, body, id: res.headers["x-pirate-writer-lifetime"] as string,
                reader: res.headers["x-pirate-reader-lifetime"] as string });
            });
          }).once("error", reject).end();
        });
        const author = () => new Promise<{ status: number; proof?: string }>((resolve, reject) => {
          request({ socketPath: join(dirname(socket), "author.sock"), method: "HEAD", path: check,
            headers: { host: new URL(nodeUrl).host }, agent: false, signal: AbortSignal.timeout(2000) }, res => {
            res.resume();
            resolve({ status: res.statusCode!, proof: res.headers["x-pirate-writer-lifetime"] as string });
          }).once("error", reject).end();
        });
        async function closed() {
          assert.equal((await read()).status, 503);
          assert.equal((await read("GET", media)).status, 503);
          assert.deepEqual(await site(socket), app);
        }
        async function recover() {
          const reader = await supply("healthy");
          assert.notEqual(reader, app.bootId);
          await until(async () => (await read()).status === 204, "reader did not recover");
          const { reader: headReader, ...head } = await read();
          const { reader: mediaReader, ...get } = await read("GET", media);
          assert.deepEqual(head, { status: 204, body: "", id: lifetime });
          assert.deepEqual(get, { status: 200, body: reader, id: lifetime });
          assert.deepEqual(await site(socket), app);
          return { headReader, mediaReader, expected: hashJson({ ...identity, bootId: reader }) };
        }
        await closed();
        if (!restart && scenario === "playback") {
          assert.deepEqual(await author(), { status: 503, proof: undefined });
          await writeFile(authorFile, writer);
          t.diagnostic("The site served without its author, with Live closed.");
        }
        if (!restart) await once(supervisor.listen(join(runtime, "private-live.sock")), "listening");
        if (!restart && scenario === "playback") {
          for (const mode of ["stall", "wrong"] as const) {
            await supply(mode);
            await closed();
            await until(() => !control, "failed probe retained its reader");
            await closed();
          }
          t.diagnostic("Missing reader, stalled GET and wrong digest left the same site answering with Live closed.");
        }
        let blocked: Promise<number> | undefined;
        const first = await recover();
        const authorProof = { status: 204, proof: hashJson({ ...identity, bootId: app.bootId, role: "author" }) };
        await until(async () => (await author()).status === 204, "author did not answer");
        assert.deepEqual(await author(), authorProof);
        if (scenario === "replacement") {
          // Simulate the application holding the completed bytes at its release
          // check. The next HEAD and referenced GET must reveal replacement.
          const completed = await read("GET", media);
          const feedReply = await read("GET", pointer);
          assert.equal(feedReply.body, media);
          control!.destroy();
          await until(async () => (await read()).status === 503, "reader not retired");
          const next = await recover();
          assert.deepEqual(await author(), authorProof, "the author did not accept the new reader");
          const final = await read(), referenced = await read("GET", feedReply.body);
          assert.equal(final.status, 204);
          assert.equal(referenced.status, 200);
          assert.notEqual(completed.reader, final.reader, "replacement validated completed bytes");
          assert.notEqual(feedReply.reader, referenced.reader, "feed crossed reader lifetimes");
          assert.deepEqual([first.headReader, first.mediaReader, completed.reader, feedReply.reader],
            Array(4).fill(first.expected));
          assert.deepEqual([next.headReader, next.mediaReader, final.reader, referenced.reader],
            Array(4).fill(next.expected));
          assert.deepEqual(await read("GET", "/chunks/" + probeReference),
            { status: 404, body: "", id: lifetime, reader: next.expected });
        } else if (scenario === "custody" || scenario === "during") {
          waiting = scenario === "during";
          const held: Promise<{ status: number }> | undefined = waiting ? read("GET", media) : undefined;
          if (held) await until(() => pending === 1, "media did not start");
          assert(control && !control.destroyed);
          await writeFile(authorFile, "e".repeat(64));
          try {
            finish.resolve();
            if (held) assert.equal((await held).status, 503, "changed custody released media");
            await closed();
            await until(() => !control, "changed custody retained control");
          } finally {
            await writeFile(authorFile, writer);
          }
        } else if (scenario === "playback") {
          assert.equal((await read("POST", media)).status, 405);
          assert.equal((await read("GET", "/")).status, 403);
          partial = true;
          blocked = read("GET", media).then(r => r.status, () => 0);
          await until(() => pending === 1, "no partial read");
          assert.equal((await read()).status, 204);
          assert.deepEqual(await site(socket), app);
          if (!restart) {
            control!.destroy();
            await until(async () => (await read()).status === 503, "lost reader still answers");
            await closed();
            partial = false;
            await recover();
            assert([0, 503].includes(await blocked));
            const held = control, before = await read();
            failed = true;
            assert.deepEqual(await read("GET", media), { ...before, status: 503 });
            failed = false;
            assert.equal((await read("GET", media)).status, 200);
            assert.deepEqual(await read(), before);
            assert.equal(control, held);
            t.diagnostic("A lost reader required a fresh probe. A failed Bee read ended alone.");
          }
        }
        run.child.kill("SIGTERM");
        assert.equal(await run.done, 0);
        if (restart) assert(blocked && [0, 503].includes(await blocked));
        await until(() => !control, "shutdown retained reader");
        await assert.rejects(site(socket));
        await assert.rejects(read());
        pending = 0;
        partial = false;
      } finally {
        if (run.child.exitCode === null) run.child.kill("SIGTERM");
        await run.done;
      }
    }
    assert.deepEqual(reads, boots);
    assert.equal(new Set(boots).size, boots.length);
    assert.deepEqual(await retained(), before);
    if (scenario === "playback") t.diagnostic("Restart used a fresh boot and whole piece. Shutdown cancelled pending playback.");
  } finally {
    finish.resolve();
    control?.destroy();
    await peer?.close();
    if (supervisor.listening) supervisor.close();
  }
}

export function fixtureActivation(endpoint: string) {
  return registerHooks({ resolve(specifier, context, next) {
    if (specifier === "./private-live-author-launcher.ts" && context.parentURL?.includes("/web2-launch.ts")) {
      const actual = next(specifier, context).url;
      const code = 'import { connect } from "node:net"; export * from ' + JSON.stringify(actual) +
        '; export async function connectAuthor() { return { socket: connect(' + JSON.stringify(endpoint) +
        '), check: async () => {} }; }';
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) };
    }
    return next(specifier, context);
  } });
}
