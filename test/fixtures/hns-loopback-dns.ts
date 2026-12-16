// Test-only loopback listeners for the HNS suites. Callers create the sockets and
// servers, this file owns binding, collision retry and complete teardown.
import type dgram from "node:dgram";
import type { EventEmitter } from "node:events";
import type http from "node:http";
import type net from "node:net";

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_MAX_ATTEMPTS = 20;

type Release = () => Promise<void>;

export interface LoopbackListener {
  port: number;
  /** Idempotent. Resolves once listeners and accepted connections are closed. */
  close: Release;
}

/** Settles on the first of listening, error or a synchronous throw, and leaves no listeners behind. */
function startListening(emitter: EventEmitter, start: () => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const settle = (finish: () => void): void => {
      emitter.off("listening", onListening);
      emitter.off("error", onError);
      finish();
    };
    const onListening = (): void => settle(resolve);
    const onError = (error: unknown): void => settle(() => reject(error));
    emitter.once("listening", onListening);
    emitter.once("error", onError);
    try {
      start();
    } catch (error) {
      onError(error);
    }
  });
}

function releaseOnce(release: Release): Release {
  let released: Promise<void> | undefined;
  return () => (released ??= release());
}

function udpRelease(udp: dgram.Socket): Release {
  return () => new Promise<void>((resolve) => udp.close(() => resolve()));
}

/** Must be called before listening so that every accepted connection is tracked. */
function serverRelease(server: net.Server): Release {
  const accepted = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => {
    accepted.add(socket);
    socket.once("close", () => accepted.delete(socket));
  });
  return () =>
    new Promise<void>((resolve) => {
      // The callback also runs, with an ignorable error, for a server that never listened.
      server.close(() => resolve());
      for (const socket of accepted) socket.destroy();
    });
}

/**
 * Binds UDP on an ephemeral port and TCP on the same port. The two port spaces are
 * independent, so the TCP port can already be taken. Each EADDRINUSE closes the whole
 * attempt before a new port is tried, and any other failure rejects at once.
 * Omit createTcp for a UDP-only authority.
 */
export async function bindLoopbackDnsPair(options: {
  createUdp: () => dgram.Socket;
  createTcp?: ((port: number) => net.Server | Promise<net.Server>) | undefined;
  maxAttempts?: number;
}): Promise<LoopbackListener> {
  const { createUdp, createTcp, maxAttempts = DEFAULT_MAX_ATTEMPTS } = options;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("loopback_dns_pair_max_attempts_invalid");
  let lastCollision: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const udp = createUdp();
    const releases: Release[] = [udpRelease(udp)];
    const releaseAll = releaseOnce(async () => {
      await Promise.all(releases.map((release) => release()));
    });
    try {
      await startListening(udp, () => {
        udp.bind(0, LOOPBACK_HOST);
      });
      const port = udp.address().port;
      if (createTcp) {
        const tcp = await createTcp(port);
        releases.push(serverRelease(tcp));
        await startListening(tcp, () => {
          tcp.listen(port, LOOPBACK_HOST);
        });
      }
      return { port, close: releaseAll };
    } catch (error) {
      await releaseAll();
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE") throw error;
      lastCollision = error;
    }
  }
  throw new Error(`loopback_dns_pair_unavailable_after_${maxAttempts}_attempts`, { cause: lastCollision });
}

export async function listenLoopbackHttp(server: http.Server): Promise<LoopbackListener> {
  const close = releaseOnce(serverRelease(server));
  try {
    await startListening(server, () => {
      server.listen(0, LOOPBACK_HOST);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { port: (server.address() as net.AddressInfo).port, close };
}
