import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const RFC1918_RE = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;
const DISPOSABLE_LOOPBACK_RE = /^10\.254\./;

/**
 * Returns an RFC1918 IPv4 address suitable for local workerd fixture egress.
 *
 * Reuses a pre-existing non-10.254.* RFC1918 address when present (e.g. a host
 * LAN interface). Inside isolated network namespaces (such as CI `unshare --net`)
 * where only `lo` exists, never borrows another concurrent test process's
 * disposable `10.254.*` loopback alias; instead attaches a process-owned
 * `10.254.X.Y/32` alias on `lo` (retrying on collision) and removes only that
 * alias on cleanup.
 */
export async function ensureRfc1918Peer(): Promise<{
  peer: string;
  cleanup: () => Promise<void>;
}> {
  const all = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  const external = all.find(
    (entry) =>
      entry.family === "IPv4" &&
      !entry.internal &&
      RFC1918_RE.test(entry.address) &&
      !DISPOSABLE_LOOPBACK_RE.test(entry.address),
  );
  if (external) return { peer: external.address, cleanup: async () => {} };
  const internal = all.find(
    (entry) =>
      entry.family === "IPv4" &&
      RFC1918_RE.test(entry.address) &&
      !DISPOSABLE_LOOPBACK_RE.test(entry.address),
  );
  if (internal) return { peer: internal.address, cleanup: async () => {} };

  const existing = new Set(
    all
      .filter((entry) => entry.family === "IPv4")
      .map((entry) => entry.address),
  );
  for (let attempt = 0; attempt < 32; attempt++) {
    const [b1, b2] = randomBytes(2);
    const octet3 = attempt === 0 ? 1 + (process.pid % 250) : 1 + (b1! % 250);
    const octet4 = 1 + (b2! % 250);
    const peer = `10.254.${octet3}.${octet4}`;
    if (existing.has(peer)) continue;
    try {
      await execFileAsync("ip", ["addr", "add", `${peer}/32`, "dev", "lo"]);
      return {
        peer,
        cleanup: async () => {
          await execFileAsync("ip", [
            "addr",
            "del",
            `${peer}/32`,
            "dev",
            "lo",
          ]).catch(() => {});
        },
      };
    } catch (error) {
      const msg =
        error instanceof Error
          ? `${error.message} ${"stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "") : ""}`
          : String(error);
      if (/file exists|RTNETLINK answers: File exists/i.test(msg)) {
        existing.add(peer);
        continue;
      }
      throw error;
    }
  }
  throw new Error("unable to allocate disposable 10.254.* loopback peer");
}
