// Simultaneous loopback port allocation so sibling test ports cannot collide.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:net";

export interface HeldLoopbackPorts {
  ports: number[];
  release(): Promise<void>;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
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
