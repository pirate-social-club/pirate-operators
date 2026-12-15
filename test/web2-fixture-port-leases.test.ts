import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { promisify } from "node:util";
import {
  leaseDistinctLoopbackPorts,
  leaseDistinctLoopbackPortTriplet,
} from "./fixtures/distinct-loopback-ports.ts";

const execFileAsync = promisify(execFile);

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function readEphemeralRange(): Promise<[number, number]> {
  const raw = (
    await readFile("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
  ).trim();
  const [minText, maxText] = raw.split(/\s+/);
  return [Number(minText), Number(maxText)];
}

async function readUnprivilegedStart(): Promise<number> {
  try {
    const raw = (
      await readFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")
    ).trim();
    return Number(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 1024;
    throw error;
  }
}

async function readListeningTcpPorts(): Promise<Set<number>> {
  const ports = new Set<number>();
  const tcp4 = await readFile("/proc/net/tcp", "utf8");
  const files = [tcp4];
  try {
    files.push(await readFile("/proc/net/tcp6", "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const raw of files) {
    for (const line of raw.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== "0A") continue;
      const local = cols[1];
      const colon = local ? local.lastIndexOf(":") : -1;
      if (colon >= 0) ports.add(Number.parseInt(local!.slice(colon + 1), 16));
    }
  }
  return ports;
}

async function deriveFreeCandidatePool(size: number): Promise<number[]> {
  const seed = await leaseDistinctLoopbackPorts(size);
  const pool = [...seed.ports];
  await seed.release();
  return pool;
}

describe("Linux Web2 fixture port leases", () => {
  it("leases a high unprivileged non-ephemeral triplet with zero TCP listeners, supports bind/stop/rebind cycles, and allows reacquisition after explicit release", async () => {
    const [ephMin, ephMax] = await readEphemeralRange();
    const unprivStart = await readUnprivilegedStart();
    const minExpected = Math.max(10240, unprivStart);
    const lease = await leaseDistinctLoopbackPortTriplet();
    try {
      assert.equal(lease.ports.length, 3);
      assert.equal(new Set(lease.ports).size, 3);
      for (const port of lease.ports) {
        assert(
          port >= minExpected && port <= 65535,
          `port ${port} must be >= ${minExpected} and <= 65535`,
        );
        assert(
          port < ephMin || port > ephMax,
          `port ${port} must lie outside ip_local_port_range ${ephMin}-${ephMax}`,
        );
      }

      // TCP ports must remain completely vacant while the abstract-socket lease is held.
      const listeningBefore = await readListeningTcpPorts();
      for (const port of lease.ports) {
        assert.equal(
          listeningBefore.has(port),
          false,
          `leased port ${port} must not have an active TCP listener`,
        );
      }

      // Bind -> stop -> rebind cycle on the leased port succeeds without releasing the lease.
      const targetPort = lease.ports[0];
      for (let cycle = 0; cycle < 3; cycle++) {
        const srv = createServer();
        try {
          srv.listen({ host: "127.0.0.1", port: targetPort, exclusive: true });
          await once(srv, "listening");
        } finally {
          await closeServer(srv);
        }
        const listeningAfterStop = await readListeningTcpPorts();
        assert.equal(listeningAfterStop.has(targetPort), false);
      }

      // While held, another request over the exact same 3-port candidate pool must fail.
      await assert.rejects(
        () =>
          leaseDistinctLoopbackPorts(1, {
            candidatePorts: lease.ports,
          }),
        /distinct_loopback_ports_exhausted/,
      );
    } finally {
      await lease.release();
    }

    // Idempotent release.
    await lease.release();

    // After release, the exact same 3 ports can be reacquired immediately.
    const reacquired = await leaseDistinctLoopbackPorts(3, {
      candidatePorts: lease.ports,
    });
    try {
      assert.deepEqual(
        [...reacquired.ports].sort((a, b) => a - b),
        [...lease.ports].sort((a, b) => a - b),
      );
    } finally {
      await reacquired.release();
    }
  });

  it("skips ports with an existing TCP listener on 127.0.0.2 via /proc/net/tcp and cleans up partial claims on failure", async () => {
    const pool = await deriveFreeCandidatePool(4);
    const occupiedPort = pool[0]!;
    // Bind on 127.0.0.2 so a 127.0.0.1 bind probe alone would succeed; this
    // proves /proc/net/tcp LISTEN-on-any-address exclusion skips occupiedPort.
    const blocker = createServer();
    blocker.listen({ host: "127.0.0.2", port: occupiedPort, exclusive: true });
    await once(blocker, "listening");

    try {
      const lease = await leaseDistinctLoopbackPorts(3, {
        candidatePorts: pool,
      });
      try {
        assert.equal(lease.ports.includes(occupiedPort), false);
        assert.deepEqual(
          [...lease.ports].sort((a, b) => a - b),
          pool.slice(1).sort((a, b) => a - b),
        );
      } finally {
        await lease.release();
      }

      // Requesting 4 ports from the 4-port pool fails (only 3 are free) and MUST release
      // all 3 partial abstract-socket claims so a subsequent 3-port lease succeeds.
      await assert.rejects(
        () =>
          leaseDistinctLoopbackPorts(4, {
            candidatePorts: pool,
          }),
        /distinct_loopback_ports_exhausted/,
      );

      const afterPartialFailure = await leaseDistinctLoopbackPorts(3, {
        candidatePorts: pool,
      });
      try {
        assert.equal(afterPartialFailure.ports.length, 3);
        assert.equal(afterPartialFailure.ports.includes(occupiedPort), false);
      } finally {
        await afterPartialFailure.release();
      }
    } finally {
      await closeServer(blocker);
    }
  });

  it("coordinates atomic cross-process claims over the same candidate pool using the normal lease namespace", async () => {
    const pool = await deriveFreeCandidatePool(6);
    const parentLease = await leaseDistinctLoopbackPorts(3, {
      candidatePorts: pool,
    });
    const workerScript = `
      import assert from "node:assert/strict";
      import { leaseDistinctLoopbackPorts } from ${JSON.stringify(
        new URL("./fixtures/distinct-loopback-ports.ts", import.meta.url).href,
      )};
      const pool = JSON.parse(process.argv[1]);
      const heldByParent = JSON.parse(process.argv[2]);
      await assert.rejects(
        () => leaseDistinctLoopbackPorts(1, { candidatePorts: heldByParent }),
        /distinct_loopback_ports_exhausted/,
      );
      const lease = await leaseDistinctLoopbackPorts(3, { candidatePorts: pool });
      try {
        process.stdout.write(JSON.stringify(lease.ports) + "\\n");
      } finally {
        await lease.release();
      }
    `;

    try {
      const { stdout } = await execFileAsync(process.execPath, [
        "--input-type=module",
        "-e",
        workerScript,
        JSON.stringify(pool),
        JSON.stringify(parentLease.ports),
      ]);
      const childPorts = JSON.parse(stdout) as number[];
      assert.equal(childPorts.length, 3);
      const combined = new Set([...parentLease.ports, ...childPorts]);
      assert.equal(
        combined.size,
        6,
        `cross-process leases must not overlap: parent=${JSON.stringify(parentLease.ports)} child=${JSON.stringify(childPorts)}`,
      );
      assert.deepEqual(
        [...combined].sort((a, b) => a - b),
        [...pool].sort((a, b) => a - b),
      );
    } finally {
      await parentLease.release();
    }
  });
});
