// Simultaneous loopback port allocation and Linux cross-process port leases so
// sibling test ports cannot collide while leaving TCP ports vacant between binds.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";

export interface HeldLoopbackPorts {
  ports: number[];
  release(): Promise<void>;
}

export interface LeasedLoopbackPorts {
  ports: number[];
  release(): Promise<void>;
}

export interface LeaseLoopbackPortsOptions {
  exclude?: Iterable<number>;
  candidatePorts?: readonly number[];
}

const DEFAULT_LEASE_PREFIX = "pirate-web2-fixture-port-";
const PREFERRED_MIN_PORT = 10240;
const MIN_UNPRIVILEGED_PORT = 1024;
const MAX_TCP_PORT = 65535;

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function readUnprivilegedPortStart(): Promise<number> {
  try {
    const raw = (
      await readFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")
    ).trim();
    const start = Number(raw);
    if (Number.isSafeInteger(start) && start >= 0 && start <= MAX_TCP_PORT) {
      return start;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return MIN_UNPRIVILEGED_PORT;
}

async function readLocalEphemeralPortRange(): Promise<[number, number]> {
  const raw = (
    await readFile("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
  ).trim();
  const parts = raw.split(/\s+/);
  assert(parts.length === 2, "invalid_linux_ip_local_port_range");
  const min = Number(parts[0]);
  const max = Number(parts[1]);
  assert(
    Number.isSafeInteger(min) &&
      Number.isSafeInteger(max) &&
      min >= 1 &&
      max <= MAX_TCP_PORT &&
      min <= max,
    "invalid_linux_ip_local_port_range",
  );
  return [min, max];
}

async function readListeningTcpPortsOnAnyAddress(): Promise<Set<number>> {
  const ports = new Set<number>();
  for (const procFile of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let raw: string;
    try {
      raw = await readFile(procFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const lines = raw.split("\n");
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i]!.trim().split(/\s+/);
      // Column 3 is socket state; 0A is TCP_LISTEN on any local address.
      if (cols.length < 4 || cols[3] !== "0A") continue;
      const local = cols[1];
      const colon = local ? local.lastIndexOf(":") : -1;
      if (colon < 0) continue;
      const port = Number.parseInt(local!.slice(colon + 1), 16);
      if (Number.isSafeInteger(port) && port > 0 && port <= MAX_TCP_PORT) {
        ports.add(port);
      }
    }
  }
  return ports;
}

function shuffleInPlace(values: number[]): void {
  for (let i = values.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = values[i]!;
    values[i] = values[j]!;
    values[j] = tmp;
  }
}

async function acquireAbstractPortClaim(
  leasePrefix: string,
  port: number,
): Promise<Server | null> {
  const server = createServer();
  // Prevent leased abstract sockets from keeping a dead test process alive
  // only if callers forget cleanup; normal callers always release explicitly.
  const abstractPath = `\0${leasePrefix}${port}`;
  try {
    server.listen(abstractPath);
    await once(server, "listening");
    server.unref();
    return server;
  } catch (error) {
    await closeServer(server).catch(() => {});
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE") return null;
    throw error;
  }
}

async function probeTcpHostBind(
  host: "127.0.0.1" | "::1",
  port: number,
  ignoreUnavailable: boolean,
): Promise<boolean> {
  const probe = createServer();
  try {
    probe.listen({ host, port, exclusive: true });
    await once(probe, "listening");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (ignoreUnavailable && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")) {
      return true;
    }
    if (code === "EADDRINUSE" || code === "EACCES") return false;
    throw error;
  } finally {
    await closeServer(probe).catch(() => {});
  }
}

async function probeLoopbackTcpBind(port: number): Promise<boolean> {
  if (!(await probeTcpHostBind("127.0.0.1", port, false))) return false;
  return probeTcpHostBind("::1", port, true);
}

/** Lease `count` distinct unprivileged non-ephemeral Linux loopback ports using
 * atomic per-port Linux abstract Unix socket names. Probes actual 127.0.0.1
 * bind and skips any existing LISTEN socket on any address in /proc/net/tcp
 * and /proc/net/tcp6, closing probes before return so TCP ports stay vacant. */
export async function leaseDistinctLoopbackPorts(
  count: number,
  options: LeaseLoopbackPortsOptions = {},
): Promise<LeasedLoopbackPorts> {
  assert(process.platform === "linux", "linux_abstract_socket_lease_required");
  assert(Number.isSafeInteger(count) && count >= 0);

  const [ephemeralMin, ephemeralMax] = await readLocalEphemeralPortRange();
  const unprivilegedStart = await readUnprivilegedPortStart();
  const minUnprivileged = Math.max(MIN_UNPRIVILEGED_PORT, unprivilegedStart);
  const preferredMin = Math.max(PREFERRED_MIN_PORT, minUnprivileged);
  const excluded = new Set(options.exclude ?? []);
  const candidates: number[] = [];
  if (options.candidatePorts !== undefined) {
    const seen = new Set<number>();
    for (const port of options.candidatePorts) {
      assert(
        Number.isSafeInteger(port) &&
          port >= minUnprivileged &&
          port <= MAX_TCP_PORT &&
          (port < ephemeralMin || port > ephemeralMax),
        "invalid_non_ephemeral_candidate_port",
      );
      if (excluded.has(port) || seen.has(port)) continue;
      seen.add(port);
      candidates.push(port);
    }
  } else {
    for (let port = preferredMin; port <= MAX_TCP_PORT; port++) {
      if (port >= ephemeralMin && port <= ephemeralMax) continue;
      if (excluded.has(port)) continue;
      candidates.push(port);
    }
    if (candidates.length < count) {
      for (let port = minUnprivileged; port < preferredMin; port++) {
        if (port >= ephemeralMin && port <= ephemeralMax) continue;
        if (excluded.has(port)) continue;
        candidates.push(port);
      }
    }
  }
  shuffleInPlace(candidates);

  const listening = await readListeningTcpPortsOnAnyAddress();
  const claimed: Array<{ port: number; server: Server }> = [];

  try {
    for (const port of candidates) {
      if (claimed.length >= count) break;
      if (listening.has(port)) continue;

      const claimServer = await acquireAbstractPortClaim(
        DEFAULT_LEASE_PREFIX,
        port,
      );
      if (!claimServer) continue;

      let usable = false;
      try {
        // Re-check /proc/net/tcp{,6} after acquiring the abstract claim to
        // reject any concurrent LISTEN socket on any address (IPv4 or IPv6),
        // then verify actual loopback bind and close the TCP probe immediately.
        const currentListening = await readListeningTcpPortsOnAnyAddress();
        if (!currentListening.has(port)) {
          usable = await probeLoopbackTcpBind(port);
        }
      } catch (error) {
        await closeServer(claimServer).catch(() => {});
        throw error;
      }

      if (!usable) {
        await closeServer(claimServer).catch(() => {});
        continue;
      }

      claimed.push({ port, server: claimServer });
    }

    assert(claimed.length === count, "distinct_loopback_ports_exhausted");
  } catch (error) {
    await Promise.all(
      claimed.map((entry) => closeServer(entry.server).catch(() => {})),
    );
    throw error;
  }

  const ports = claimed.map((entry) => entry.port);
  let released = false;
  return {
    ports,
    async release() {
      if (released) return;
      released = true;
      await Promise.all(
        claimed.map((entry) => closeServer(entry.server).catch(() => {})),
      );
    },
  };
}

/** Lease a distinct non-ephemeral loopback port triplet
 * (`[upstreamPort, ingressHttpPort, ingressHttpsPort]`) across a host's full
 * lifecycle while leaving all three TCP ports vacant until services bind them. */
export async function leaseDistinctLoopbackPortTriplet(
  options: LeaseLoopbackPortsOptions = {},
): Promise<{
  ports: [number, number, number];
  release(): Promise<void>;
}> {
  const leased = await leaseDistinctLoopbackPorts(3, options);
  return {
    ports: [leased.ports[0]!, leased.ports[1]!, leased.ports[2]!],
    release: leased.release,
  };
}

/** Bind `count` distinct ephemeral TCP ports on 127.0.0.1 simultaneously and
 * keep them bound until `release()` is called. Any excluded port that the OS
 * happens to hand back stays held until all `count` ports are allocated so the
 * kernel cannot return it twice; excluded sockets are closed before return. */
export async function holdDistinctLoopbackPorts(
  count: number,
  exclude: Iterable<number> = [],
): Promise<HeldLoopbackPorts> {
  assert(Number.isSafeInteger(count) && count >= 0);
  const forbidden = new Set(exclude);
  const maxAttempts = count + forbidden.size;
  const kept: Server[] = [];
  const skipped: Server[] = [];
  const ports: number[] = [];
  let attempts = 0;
  try {
    while (ports.length < count) {
      assert(attempts++ < maxAttempts, "distinct_loopback_ports_exhausted");
      const server = createServer();
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
      } catch (error) {
        await closeServer(server).catch(() => {});
        throw error;
      }
      const address = server.address();
      assert(address && typeof address !== "string");
      if (forbidden.has(address.port)) {
        skipped.push(server);
        continue;
      }
      forbidden.add(address.port);
      kept.push(server);
      ports.push(address.port);
    }
    await Promise.all(skipped.splice(0).map((s) => closeServer(s)));
  } catch (error) {
    await Promise.all(
      [...kept, ...skipped].map((s) => closeServer(s).catch(() => {})),
    );
    throw error;
  }
  let released = false;
  return {
    ports,
    async release() {
      if (released) return;
      released = true;
      await Promise.all(kept.map((s) => closeServer(s)));
    },
  };
}

/** Allocate `count` mutually distinct loopback TCP ports (none in `exclude`)
 * by holding all sockets open simultaneously before releasing them. */
export async function allocateDistinctLoopbackPorts(
  count: number,
  exclude: Iterable<number> = [],
): Promise<number[]> {
  const held = await holdDistinctLoopbackPorts(count, exclude);
  try {
    return held.ports;
  } finally {
    await held.release();
  }
}
