// Disabled by default. The installed unit commits to the launcher's
// exact projection. No caller chooses the destination, method or headers.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { get } from "node:http";
import { isIPv4, Socket } from "node:net";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { exact, object } from "../../packages/community/common.ts";
import { hash, privateDirectory, writePrivateFileOnce } from "../linux/backend-state.ts";
import { readPrivateText } from "../linux/installed-records.ts";
import { WRITER_PORT } from "../linux/writer-ingress.ts";
import { startPrivateLivePeer } from "./private-live-peer.ts";

export interface PrivateLiveServiceConfig {
  directory: string;
  uid: number;
  identity: {
    hostInstallationId: string; durableScope: string; generation: number; originalDigest: string;
    feedOwner: string; nodeUrl: string; gatewayUrl: string; paidOwner: string; hostWallet: string;
  };
  serviceIP: string;
  playbackHash: string;
  playbackTokenFile: string;
  writerInputs: string;
}

function playback(host: string, ip: string, token: string) {
  // Only startPrivateLivePeer's three validated paths reach this closure.
  return (path: string, signal: AbortSignal) => new Promise<Response>((resolve, reject) => {
    get({
      host: "127.0.0.1", port: WRITER_PORT, path, signal, agent: false, maxHeaderSize: 16_384,
      headers: { host, "x-real-ip": ip, authorization: "Bearer " + token, "accept-encoding": "identity" },
    }, reply => {
      const status = reply.statusCode!;
      if (status !== 200) {
        reply.destroy();
        resolve(new Response(null, { status: status >= 400 && status <= 599 ? status : 502 }));
        return;
      }
      try {
        const headers = new Headers();
        for (const key of ["content-length", "content-encoding", "swarm-feed-index", "swarm-feed-index-next"]) {
          const values = reply.headersDistinct[key];
          if (values) {
            assert(values.length === 1);
            headers.set(key, values[0]!);
          }
        }
        resolve(new Response(Readable.toWeb(reply) as unknown as BodyInit, { headers }));
      } catch (error) {
        reply.destroy();
        reject(error);
      }
    }).on("error", reject);
  });
}

async function run() {
  const installed = process.argv[4] === "--installed";
  const paired = process.argv.length === 5 && (installed || process.argv[4] === "--paired");
  assert(process.argv.length === 4 || paired);
  const raw = await readPrivateText(process.argv[2]!, installed ? 16 * 1024 ** 2 : 16_384);
  assert(hash(raw) === process.argv[3]);
  const text = installed ? await (await import("../linux/private-live-installed.ts")).installedPlayback(raw) : raw;
  const config = object(JSON.parse(text));
  exact(config, ["directory", "uid", "identity", "serviceIP", "playbackHash", "playbackTokenFile", "writerInputs"]);
  const { directory, uid, serviceIP, playbackHash, playbackTokenFile, writerInputs } = config;
  assert(typeof directory === "string" && directory === process.env.RUNTIME_DIRECTORY &&
    basename(directory) === "private-live" && uid === process.geteuid!());
  await privateDirectory(directory);
  assert((await readdir(directory)).length === 0);
  // Fail before reading any credential if the unit did not mask the site's inputs.
  assert(typeof writerInputs === "string");
  const masked = await lstat(writerInputs);
  assert(masked.isDirectory() && (masked.mode & 0o777) === 0);
  // Fail closed even if the manager ignored PrivatePIDs or the original
  // directory was chmod 000. procfs must show this namespace's init.
  assert(process.pid === 1 || (process.pid === 2 && process.ppid === 1));
  const pidNamespace = await readlink("/proc/self/ns/pid");
  assert(pidNamespace !== "pid:[4026531836]" && pidNamespace === await readlink("/proc/1/ns/pid"));
  const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n");
  assert(mounts.some(line => line.split(" ")[4] === writerInputs));
  const status = await readFile("/proc/self/status", "utf8");
  assert(/^CapEff:\s+0+$/m.test(status) && /^CapPrm:\s+0+$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status));
  await readdir(writerInputs).then(() => assert.fail("private_live_inputs_accessible"),
    (error: NodeJS.ErrnoException) => assert(error.code === "EACCES"));
  assert(typeof serviceIP === "string" && isIPv4(serviceIP) && typeof playbackTokenFile === "string");
  const token = (await readPrivateText(playbackTokenFile, 1026)).replace(/\r?\n$/, "");
  assert(/^[\x21-\x7e]{32,1024}$/.test(token) && hash(token) === playbackHash, "private_live_auth_invalid");
  const identity = object(config.identity);
  assert(!Object.hasOwn(identity, "bootId") && typeof identity.nodeUrl === "string");
  const reader = JSON.stringify({ ...identity, bootId: randomBytes(32).toString("hex") });
  const peer = await startPrivateLivePeer(directory, reader, playback(new URL(identity.nodeUrl).host, serviceIP, token));
  try {
    // Publish only after listen. The manager removes the entire child at stop.
    await writePrivateFileOnce(join(directory, "reader.json"), Buffer.from(reader));
  } catch (error) {
    await peer.close();
    throw error;
  }
  let channel: Socket | undefined;
  const stop = () => {
    channel?.destroy();
    void peer.close().catch(() => process.exit(1));
  };
  if (paired) {
    const control = channel = new Socket({ fd: 0, readable: true, writable: true });
    control.once("error", () => control.destroy());
    control.once("close", stop);
    control.once("data", () => control.destroy());
    control.write(JSON.parse(reader).bootId);
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (import.meta.main) {
  run().catch(() => {
    process.stderr.write("private_live_service_failed\n");
    process.exitCode = 1;
  });
}
