// One fresh test process per frozen case. Register the comparison before the
// fixture registers its cleanup, so all children use the very same inputs.
import "./author-outage-evidence-preload.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { Server, Socket } from "node:net";
import { dirname, join } from "node:path";
import { beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../../packages/community/common.ts";

const trace = process.env.OUTAGE_TRACE!;
const length = Number(process.env.OUTAGE_BYTES);
const playback = process.env.OUTAGE_CASE === "restart";
const preload = new URL("./author-outage-evidence-preload.ts", import.meta.url);
process.env.NODE_OPTIONS = ((process.env.NODE_OPTIONS ?? "") + " --import=" + preload.href).trim();
const stage = (name: string) => appendFileSync(trace + ".steps", name + "\n", { mode: 0o600 });

type Session = {
  runtime: string; commands: string[]; boot?: string; nonce?: string; closed: boolean;
  reader?: string; media?: string; author?: string;
};
const sessions: Session[] = [];
let checked = 0;
subscribe("child_process", message => {
  const child = (message as { process: ChildProcess }).process;
  child.once("spawn", () => {
    if (child.spawnargs.at(-2) !== "deploy/linux/web2-launch.ts") return;
    const dir = dirname(child.spawnargs.at(-1)!);
    let stdout = "", stderr = "";
    child.stdout!.on("data", chunk => { stdout += chunk; });
    child.stderr!.on("data", chunk => { stderr += chunk; });
    child.once("close", () => {
      for (const file of ["writer", "feed"]) {
        const value = readFileSync(join(dir, file), "utf8");
        assert(!stdout.includes(value) && !stderr.includes(value));
      }
      checked++;
    });
  });
});

// Observe the accepted side, including failed handshakes. Retain no records,
// payloads or credential bytes. A custody call with the returned nonce follows
// the launcher's successful verification of the bind response.
subscribe("net.server.socket", message => {
  const { socket } = message as { socket: Socket & { server: Server } };
  const address = socket.server.address();
  if (typeof address !== "string" || !address.endsWith("/activation.sock")) return;
  const session: Session = { runtime: dirname(address), commands: [], closed: false };
  sessions.push(session);
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const end = 4 + pending.readUInt32BE();
      if (pending.length < end) return;
      const frame = JSON.parse(pending.toString("utf8", 4, end));
      pending = pending.subarray(end);
      session.commands.push(frame.command);
      assert(frame.id === session.commands.length);
      if (frame.id === 1) {
        assert(frame.command === "bind" && frame.nonce === "");
        session.boot = frame.args.bootId;
      } else {
        assert(/^[a-f0-9]{64}$/.test(frame.nonce) && frame.nonce !== session.boot);
        session.nonce ??= frame.nonce;
        assert(session.nonce === frame.nonce);
      }
    }
  });
  socket.once("close", () => {
    assert.equal(pending.length, 0);
    session.closed = true;
  });
});
subscribe("http.client.response.finish", message => {
  const { request, response } = message as { request: ClientRequest; response: IncomingMessage };
  const session = sessions.at(-1);
  if (!session || session.closed) return;
  const reader = response.headers["x-pirate-reader-lifetime"];
  const writer = response.headers["x-pirate-writer-lifetime"];
  if (request.method === "HEAD" && response.statusCode === 204 && typeof writer === "string") {
    if (typeof reader === "string") {
      if (!session.reader) {
        const raw = readFileSync(join(session.runtime, "private-live", "reader.json"), "utf8");
        assert.equal(reader, hashJson(JSON.parse(raw)));
        session.reader = reader;
      }
    } else session.author ??= writer;
  }
  if (request.method === "GET" && response.statusCode === 200 && typeof reader === "string")
    session.media ??= reader;
});

type Observation = {
  arm: string; code: number; events: string[]; path: string; argv: string[]; runtime: string;
  digest: string; initialize: boolean; serve: boolean;
};
function observations(): Observation[] {
  return existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(row => JSON.parse(row)) : [];
}

async function refused(first: Observation, arm: "late" | "absent") {
  const before = observations().length, connections = sessions.length;
  const child = spawn(process.execPath, [...first.argv, "deploy/linux/web2-launch.ts", first.path], {
    timeout: 45000, env: { ...process.env, OUTAGE_ARM: arm },
  });
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  const [code, signal] = await once(child, "close");
  assert(code === 1 && signal === null);
  assert.equal(checked, before + 1);
  const failures = errors.split("\n").filter(line => line.includes("web2-launch-failed"));
  assert.equal(failures.length, 1);
  const { elapsedMs, ...failure } = JSON.parse(failures[0]!);
  assert(Number.isInteger(elapsedMs) && elapsedMs >= 0);
  assert.deepEqual(failure, { event: "web2-launch-failed", phase: "serve", step: "native-config", error: "ENOENT" });
  assert.equal(sessions.length, connections);
  const added = observations().slice(before);
  assert.equal(added.length, 1);
  if (arm === "late") {
    assert.deepEqual(added[0]!.events.filter(e => e === "installed lookup" || e === "realpath ENOENT"),
      ["installed lookup", "realpath ENOENT"]);
    stage("installed lookup");
  }
  const events = arm === "late"
    ? ["resolved", "installed lookup", "realpath ENOENT", "fixture registered"]
    : ["activation registered", "resolved", "connect", "connect ENOENT", "fixture registered"];
  assert.deepEqual(added, [{ ...first, arm, events, code: 1, initialize: true, serve: false }]);
}

async function compare() {
  const rows = observations();
  if (rows.length) stage("CLI observed");
  const count = length === 68 ? 0 : playback ? 2 : 1;
  assert.equal(rows.length, count);
  assert.equal(checked, count);
  assert.equal(sessions.length, count + Number(playback || length === 68));
  for (let i = 0; i < 100 && sessions.some(s => !s.closed); i++) await delay(10);
  assert(sessions.every(s => s.closed));
  if (playback) assert.deepEqual(sessions.shift()!.commands, ["bind"]);
  for (const session of sessions) {
    assert.deepEqual(session.commands.slice(0, 2), ["bind", "custody"]);
    assert(session.commands.slice(2).every(command => command === "custody" || command === "ready"));
    assert.equal(session.commands.filter(command => command === "ready").length, Number(length !== 68));
  }
  if (length === 68) return stage("path refused");
  const first = rows[0]!;
  assert.equal(Buffer.byteLength(first.runtime), length);
  assert(first.argv.length === 2 && first.argv[0] === "--import");
  assert.deepEqual(rows, Array(count).fill({ ...first, arm: "early", code: 0, initialize: true, serve: true,
    events: ["activation registered", "resolved", "connect", "fixture registered"] }));
  for (const session of sessions) {
    assert(session.reader && session.reader === session.media && session.author && session.reader !== session.author);
  }
  for (const key of ["boot", "nonce", "reader", "author"] as const)
    assert.equal(new Set(sessions.map(s => s[key])).size, count);
  stage(playback ? "two paired boots" : "one paired boot");
  stage("registration before resolution with one bind per boot");
  await refused(first, "late");
  stage("resolved before registration with zero connections");
  await refused(first, "absent");
  stage("absent endpoint");
}

beforeEach(t => {
  assert("after" in t, "Expected a TestContext for the outage case");
  t.after(async () => {
    // Preserve cleanup on failure. The outer test requires the complete record.
    try { await compare(); } catch {
      stage("comparison failed");
      process.exitCode = 1;
    }
  });
});

stage("setup");
await import("../web2-release-verification-bounds.test.ts");
