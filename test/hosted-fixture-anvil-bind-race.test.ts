import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import {
  hostedFixture,
  parseAnvilListeningLine,
  startHostedAnvil,
} from "./fixtures/hosted-community-enrollment.ts";
import { refuseBodyless } from "./fixtures/stray-request.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** A request that another test meant for a port it had given back. */
async function assertStrayIsNamed(url: string) {
  const answer = await fetch(url + "/stray", { signal: AbortSignal.timeout(5_000) }),
    text = await answer.text();
  assert.equal(answer.status, 400);
  assert.match(text, /^stray request without a body: GET \/stray from 127\.0\.0\.1:\d+, /);
  assert(text.includes(`, ${process.pid} `) && text.includes("hosted-fixture-anvil-bind-race"), text);
}

async function startMockJsonRpc(options: {
  chainIdHex: string;
  blockNumberHex: string;
  timestampHex: string;
}) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bytes = Buffer.concat(chunks);
    if (refuseBodyless(req, res, bytes)) return;
    const body = JSON.parse(bytes.toString("utf8")) as {
      id?: unknown;
      method?: string;
    };
    if (body.method === "eth_chainId") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: options.chainIdHex }));
      return;
    }
    if (body.method === "eth_getBlockByNumber") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            number: options.blockNumberHex,
            timestamp: options.timestampHex,
            hash: "0x" + "1".repeat(64),
            parentHash: "0x" + "0".repeat(64),
            nonce: "0x0000000000000000",
            sha3Uncles: "0x" + "0".repeat(64),
            logsBloom: "0x" + "0".repeat(512),
            transactionsRoot: "0x" + "0".repeat(64),
            stateRoot: "0x" + "0".repeat(64),
            receiptsRoot: "0x" + "0".repeat(64),
            miner: "0x" + "0".repeat(40),
            difficulty: "0x0",
            totalDifficulty: "0x0",
            extraData: "0x",
            size: "0x100",
            gasLimit: "0x1c9c380",
            gasUsed: "0x0",
            transactions: [],
            uncles: [],
          },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: null }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return {
    port: addr.port,
    close: async () => {
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}

test("parseAnvilListeningLine accepts only complete loopback port lines in range 1..65535", () => {
  assert.equal(parseAnvilListeningLine("Listening on 127.0.0.1:41234"), 41234);
  assert.equal(parseAnvilListeningLine("  Listening on 127.0.0.1:1  "), 1);
  assert.equal(parseAnvilListeningLine("Listening on 127.0.0.1:65535"), 65535);
  assert.equal(parseAnvilListeningLine("Listening on 127.0.0.1:0"), null);
  assert.equal(parseAnvilListeningLine("Listening on 127.0.0.1:65536"), null);
  assert.equal(parseAnvilListeningLine("Listening on 0.0.0.0:8545"), null);
  assert.equal(parseAnvilListeningLine("prefix Listening on 127.0.0.1:8545"), null);
  assert.equal(parseAnvilListeningLine("Listening on 127.0.0.1:8545 extra"), null);
});

test("startHostedAnvil never emits stdout key banners, bounds stderr, and escalates SIGTERM to SIGKILL on startup timeout", async (t) => {
  const fakeKeyBanner =
    "Private Keys\n==================\n(0) 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80\n";

  // 1. Premature exit after printing key banner + oversized stderr: stdout key banner never appears, stderr is bounded.
  await assert.rejects(
    () =>
      startHostedAnvil({
        chainId: 31337,
        initialTimestamp: 1800000000,
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write(${JSON.stringify(fakeKeyBanner)}); process.stderr.write("E".repeat(8000) + "TAIL_MARKER"); process.exit(1);`,
        ],
        startupTimeoutMs: 5_000,
      }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /anvil_exited_before_listening\(code=1,signal=null\)/);
      assert.equal(err.message.includes("0xac0974bec39a"), false, "stdout key banner must never leak into error");
      assert.equal(err.message.includes("Private Keys"), false, "stdout banner header must never leak into error");
      assert.equal(err.message.includes("TAIL_MARKER"), true, "rolling stderr tail should retain recent diagnostics");
      assert(err.message.length < 3000, `error length should stay bounded, got ${err.message.length}`);
      return true;
    },
  );

  // 2. Startup timeout with child ignoring SIGTERM: error omits stdout key banner and SIGKILL terminates the child.
  let leakedPid: number | undefined;
  const pidServer = createServer((req, res) => {
    const pid = Number(new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("pid"));
    if (Number.isInteger(pid) && pid > 0) leakedPid = pid;
    res.writeHead(200);
    res.end("ok");
  });
  pidServer.listen(0, "127.0.0.1");
  await once(pidServer, "listening");
  t.after(async () => {
    pidServer.closeAllConnections();
    if (pidServer.listening) {
      await new Promise<void>((resolve) => pidServer.close(() => resolve()));
    }
  });
  const pidAddr = pidServer.address();
  assert(pidAddr && typeof pidAddr !== "string");

  await assert.rejects(
    () =>
      startHostedAnvil({
        chainId: 31337,
        initialTimestamp: 1800000000,
        command: process.execPath,
        args: [
          "-e",
          `
            process.on("SIGTERM", () => {});
            process.stdout.write(${JSON.stringify(fakeKeyBanner)});
            process.stdout.write("Listening on 127.0.0.1:45678");
            fetch("http://127.0.0.1:${pidAddr.port}/?pid=" + process.pid).catch(() => {});
            setInterval(() => {}, 1000);
          `,
        ],
        startupTimeoutMs: 350,
        stopGraceMs: 150,
        killGraceMs: 1_000,
      }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /anvil_startup_timeout/);
      assert.equal(err.message.includes("0xac0974bec39a"), false);
      return true;
    },
  );
  assert(leakedPid !== undefined, "expected child to report its PID before timeout");
  assert.equal(isPidAlive(leakedPid), false, "child ignoring SIGTERM must be terminated via SIGKILL on startup failure");
});

test("startHostedAnvil parses chunk-split newline-delimited listening lines and verifies chain identity", async (t) => {
  const initialTimestamp = 1800000000;
  const goodRpc = await startMockJsonRpc({
    chainIdHex: "0x7a69",
    blockNumberHex: "0x0",
    timestampHex: "0x" + initialTimestamp.toString(16),
  });
  t.after(() => goodRpc.close());

  const portStr = String(goodRpc.port);
  const splitIdx = Math.max(1, Math.floor(portStr.length / 2));
  const partA = portStr.slice(0, splitIdx);
  const partB = portStr.slice(splitIdx);

  // Oversized garbage line (> 4096 bytes) ending with a fake listening string must be ignored,
  // out-of-range ports must be ignored, and a chunk-split complete line must resolve.
  const anvil = await startHostedAnvil({
    chainId: 31337,
    initialTimestamp,
    command: process.execPath,
    args: [
      "-e",
      `
        process.stdout.write("X".repeat(5000) + "Listening on 127.0.0.1:12345\\n");
        process.stdout.write("Listening on 127.0.0.1:0\\n");
        process.stdout.write("Listening on 127.0.0.1:99999\\n");
        process.stdout.write("Listening on 127.0.0.1:${partA}");
        setTimeout(() => process.stdout.write("${partB}\\n"), 40);
        setInterval(() => {}, 1000);
      `,
    ],
    startupTimeoutMs: 5_000,
    stopGraceMs: 500,
  });
  t.after(() => anvil.stop());
  assert.equal(anvil.port, goodRpc.port);
  await assertStrayIsNamed(`http://127.0.0.1:${goodRpc.port}`);
  assert.equal(await anvil.local.getChainId(), 31337);
  await anvil.stop();
  assert(anvil.pid !== undefined);
  assert.equal(isPidAlive(anvil.pid), false);

  // Wrong chainId / wrong genesis identity must fail closed and terminate the spawned child.
  const wrongRpc = await startMockJsonRpc({
    chainIdHex: "0x18c7",
    blockNumberHex: "0x0",
    timestampHex: "0x" + initialTimestamp.toString(16),
  });
  t.after(() => wrongRpc.close());

  await assert.rejects(
    () =>
      startHostedAnvil({
        chainId: 31337,
        initialTimestamp,
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write("Listening on 127.0.0.1:${wrongRpc.port}\\n"); setInterval(() => {}, 1000);`,
        ],
        startupTimeoutMs: 5_000,
        stopGraceMs: 500,
      }),
    /anvil chainId mismatch/,
  );

  // An accepted socket that stalls without replying must be bounded by the readiness timeout
  // rather than hanging on viem's default HTTP timeout, and must terminate the spawned child.
  const stalledServer = createServer(() => {
    // Intentionally accept and never write a response.
  });
  stalledServer.listen(0, "127.0.0.1");
  await once(stalledServer, "listening");
  t.after(async () => {
    stalledServer.closeAllConnections();
    if (stalledServer.listening) {
      await new Promise<void>((resolve) => stalledServer.close(() => resolve()));
    }
  });
  const stalledAddr = stalledServer.address();
  assert(stalledAddr && typeof stalledAddr !== "string");

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      startHostedAnvil({
        chainId: 31337,
        initialTimestamp,
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write("Listening on 127.0.0.1:${stalledAddr.port}\\n"); setInterval(() => {}, 1000);`,
        ],
        startupTimeoutMs: 400,
        stopGraceMs: 250,
      }),
  );
  const elapsedMs = Date.now() - startedAt;
  assert(
    elapsedMs < 2_500,
    `stalled readiness socket must fail within bounded startup timeout, took ${elapsedMs}ms`,
  );
});

test("concurrent startHostedAnvil startups bind distinct OS-assigned ports with zero EADDRINUSE", async (t) => {
  const specs = [
    { chainId: 31337, initialTimestamp: 1800000000, lowFeeQuote: false },
    { chainId: 6343, initialTimestamp: Math.floor(Date.now() / 1000) - 30, lowFeeQuote: false },
    { chainId: 31337, initialTimestamp: 1800000001, lowFeeQuote: true },
    { chainId: 6343, initialTimestamp: Math.floor(Date.now() / 1000) - 29, lowFeeQuote: true },
    { chainId: 31337, initialTimestamp: 1800000002, lowFeeQuote: false },
    { chainId: 6343, initialTimestamp: Math.floor(Date.now() / 1000) - 28, lowFeeQuote: false },
    { chainId: 31337, initialTimestamp: 1800000003, lowFeeQuote: true },
    { chainId: 6343, initialTimestamp: Math.floor(Date.now() / 1000) - 27, lowFeeQuote: false },
  ];
  const started: Array<Awaited<ReturnType<typeof startHostedAnvil>>> = [];
  t.after(async () => {
    await Promise.allSettled(started.map((a) => a.stop()));
  });
  const outcomes = await Promise.allSettled(
    specs.map(async (spec) => {
      const instance = await startHostedAnvil(spec);
      started.push(instance);
      return instance;
    }),
  );
  const firstRejected = outcomes.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
  );
  if (firstRejected) throw firstRejected.reason;
  const instances = outcomes.map(
    (outcome) =>
      (outcome as PromiseFulfilledResult<Awaited<ReturnType<typeof startHostedAnvil>>>).value,
  );

  const ports = new Set(instances.map((a) => a.port));
  assert.equal(ports.size, specs.length, "each concurrent Anvil child must own a distinct port");
  for (let i = 0; i < instances.length; i++) {
    const observedChainId = await instances[i]!.local.getChainId();
    assert.equal(observedChainId, specs[i]!.chainId);
  }

  const pids = instances.map((a) => a.pid).filter((p): p is number => p !== undefined);
  assert.equal(pids.length, specs.length);
  await Promise.all(instances.map((a) => a.stop()));
  for (const pid of pids) {
    assert.equal(isPidAlive(pid), false, `Anvil PID ${pid} should exit cleanly after stop()`);
  }
});

test("concurrent hostedFixture startups succeed in parallel and preserve return shapes", async (t) => {
  const configs: Array<{ chainId?: 31337 | 6343; lowFeeQuote?: boolean }> = [
    {},
    { chainId: 6343 },
    { lowFeeQuote: true },
    { chainId: 6343, lowFeeQuote: true },
  ];
  const started: Array<Awaited<ReturnType<typeof hostedFixture>>> = [];
  t.after(async () => {
    await Promise.allSettled(started.map((f) => f.close()));
  });
  const outcomes = await Promise.allSettled(
    configs.map(async (opts) => {
      const fixture = await hostedFixture({ challengeSeconds: 20 }, opts);
      started.push(fixture);
      return fixture;
    }),
  );
  const firstRejected = outcomes.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
  );
  if (firstRejected) throw firstRejected.reason;
  const fixtures = outcomes.map(
    (outcome) =>
      (outcome as PromiseFulfilledResult<Awaited<ReturnType<typeof hostedFixture>>>).value,
  );

  const proxyUrls = new Set(fixtures.map((f) => f.proxyUrl));
  assert.equal(proxyUrls.size, configs.length, "each concurrent hostedFixture must expose a distinct proxyUrl");
  for (let i = 0; i < fixtures.length; i++) {
    const f = fixtures[i]!;
    const expectedChainId = configs[i]!.chainId ?? 31337;
    if (i === 0) await assertStrayIsNamed(f.proxyUrl);
    assert.equal(await f.local.getChainId(), expectedChainId);
    assert.match(f.directory, /^0x[0-9a-f]{40}$/);
    assert.match(f.posts.address, /^0x[0-9a-f]{40}$/);
  }
});
