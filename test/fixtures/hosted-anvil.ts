// The Wizard and hosted fixtures share the same node startup and cleanup.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createPublicClient, http } from "viem";
import { foundry } from "viem/chains";

const ANVIL_LISTENING_LINE = /^\s*Listening on 127\.0\.0\.1:(\d+)\s*$/;
const ANVIL_MAX_STDOUT_LINE_BYTES = 4096;
const ANVIL_MAX_STDERR_BYTES = 2048;

/** Exit fields stay null until the owned child has actually exited. */
export interface AnvilChildRecord {
  pid: number | undefined;
  port: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export function parseAnvilListeningLine(line: string): number | null {
  const match = ANVIL_LISTENING_LINE.exec(line);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

async function waitExitedWithin(
  exited: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function startHostedAnvil(options: {
  chainId: number;
  initialTimestamp: number;
  lowFeeQuote?: boolean;
  command?: string;
  args?: string[];
  startupTimeoutMs?: number;
  stopGraceMs?: number;
  killGraceMs?: number;
}) {
  const {
    chainId,
    initialTimestamp,
    lowFeeQuote = false,
    command = "anvil",
    startupTimeoutMs = 15_000,
    stopGraceMs = 5_000,
    killGraceMs = 2_000,
  } = options;
  const fixtureChain = { ...foundry, id: chainId };
  const args = options.args ?? [
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--chain-id",
    String(chainId),
    "--timestamp",
    String(initialTimestamp),
    "--slots-in-an-epoch",
    "1",
    "--max-persisted-states",
    "10000",
    // Opt-in low-fee quote for packaged publication rehearsal: the signed
    // runtime caps gasPrice at 30,000,000 wei and anvil's default 1 gwei min
    // priority floor alone exceeds that. Off by default; other consumers keep
    // the prior fee market. Matches web2-first-song-chain.ts when enabled.
    ...(lowFeeQuote
      ? [
          "--block-base-fee-per-gas",
          "1000000",
          "--gas-price",
          "1000000",
          "--disable-min-priority-fee",
        ]
      : []),
  ];
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  const exitState: {
    settled: boolean;
    code: number | null;
    signal: NodeJS.Signals | null;
  } = { settled: false, code: null, signal: null };
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("exit", (code, signal) => {
        exitState.settled = true;
        exitState.code = code;
        exitState.signal = signal;
        resolve({ code, signal });
      });
    },
  );
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (
        child.pid === undefined ||
        exitState.settled ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      const graceful = await waitExitedWithin(exited, stopGraceMs);
      if (
        !graceful &&
        !exitState.settled &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        try {
          child.kill("SIGKILL");
        } catch {
          return;
        }
        await waitExitedWithin(exited, killGraceMs);
      }
    })();
    return stopPromise;
  };

  // Keep only a bounded rolling stderr tail for the child's lifetime and scan
  // startup stdout line-by-line (never buffering unbounded output or emitting
  // Anvil's development-key startup banner in error messages).
  let pendingStdoutLine = "";
  let stdoutLineTruncated = false;
  let stderrTail = "";
  let port: number | null = null;
  const childRecord = (): AnvilChildRecord => ({
    pid: child.pid,
    port,
    exitCode: child.exitCode,
    signal: child.signalCode,
    stderr: stderrTail,
  });
  try {
    port = await new Promise<number>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.off("data", onStdout);
        child.off("error", onError);
        // Drain streams after startup so Anvil cannot block on full pipes.
        child.stdout.resume();
        child.stderr.resume();
        fn();
      };
      const onStdout = (chunk: Buffer) => {
        if (done) return;
        pendingStdoutLine += chunk.toString("utf8");
        const lines = pendingStdoutLine.split(/\r?\n/);
        pendingStdoutLine = lines.pop() ?? "";
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (i === 0 && stdoutLineTruncated) {
            stdoutLineTruncated = false;
            continue;
          }
          const parsedPort = parseAnvilListeningLine(line);
          if (parsedPort !== null) {
            finish(() => resolve(parsedPort));
            return;
          }
        }
        if (pendingStdoutLine.length > ANVIL_MAX_STDOUT_LINE_BYTES) {
          pendingStdoutLine = "";
          stdoutLineTruncated = true;
        }
      };
      const onStderr = (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(
          -ANVIL_MAX_STDERR_BYTES,
        );
      };
      const onError = (err: Error) => finish(() => reject(err));
      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              `anvil_startup_timeout${stderrTail ? `\nstderr:\n${stderrTail}` : ""}`,
            ),
          ),
        );
      }, startupTimeoutMs);
      child.stdout.on("data", onStdout);
      child.stderr.on("data", onStderr);
      child.once("error", onError);
      void exited.then((info) =>
        finish(() =>
          reject(
            new Error(
              `anvil_exited_before_listening(code=${info.code},signal=${info.signal})${stderrTail ? `\nstderr:\n${stderrTail}` : ""}`,
            ),
          ),
        ),
      );
    });

    const url = `http://127.0.0.1:${port}`;
    const rpc = async (method: string, params: unknown[] = [], signal?: AbortSignal) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal,
      });
      const result = (await response.json()) as {
        result: unknown;
        error?: unknown;
      };
      if (result.error) throw Error(JSON.stringify(result.error));
      return result.result;
    };
    const local = createPublicClient({
      transport: http(url, { retryCount: 0 }),
      chain: fixtureChain,
    });

    let verified = false;
    let lastVerifyError: unknown;
    const verifyDeadline = Date.now() + Math.min(startupTimeoutMs, 5_000);
    while (Date.now() < verifyDeadline) {
      if (exitState.settled || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `anvil_exited_before_ready(code=${exitState.code ?? child.exitCode},signal=${exitState.signal ?? child.signalCode})${stderrTail ? `\nstderr:\n${stderrTail}` : ""}`,
        );
      }
      const remainingMs = verifyDeadline - Date.now();
      if (remainingMs <= 0) break;
      const probeClient = createPublicClient({
        transport: http(url, {
          retryCount: 0,
          timeout: Math.max(50, Math.min(1_000, remainingMs)),
        }),
        chain: fixtureChain,
      });
      try {
        const [observedChainId, genesisBlock] = await Promise.all([
          probeClient.getChainId(),
          probeClient.getBlock({ blockTag: "latest" }),
        ]);
        assert.equal(observedChainId, chainId, "anvil chainId mismatch");
        assert.equal(genesisBlock.number, 0n, "expected fresh anvil genesis block 0");
        assert.equal(
          genesisBlock.timestamp,
          BigInt(initialTimestamp),
          "expected anvil genesis timestamp to match spawned child",
        );
        assert.equal(
          exitState.settled || child.exitCode !== null || child.signalCode !== null,
          false,
          "expected spawned anvil child to remain alive after readiness check",
        );
        verified = true;
        break;
      } catch (err) {
        lastVerifyError = err;
        if (err instanceof assert.AssertionError) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!verified) {
      throw lastVerifyError instanceof Error
        ? lastVerifyError
        : new Error("anvil readiness verification failed");
    }

    return {
      pid: child.pid,
      port,
      url,
      local,
      rpc,
      stop,
      childRecord,
    };
  } catch (err) {
    await stop();
    if (err instanceof Error) Object.assign(err, { anvilChild: childRecord() });
    throw err;
  }
}
