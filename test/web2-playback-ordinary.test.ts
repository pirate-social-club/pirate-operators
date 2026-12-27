import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { registerHooks } from "node:module";
import type { Server, Socket } from "node:net";
import test, { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

// Keep the frozen titles and run each in its own process, including the refusal.
const cases = [
  ["playback", "closes only Live across application startup, reader loss and restart"],
  ["replacement", "protects reader continuity across release and feed reads"],
  ["custody", "protects custody after a successful probe"],
  ["during", "protects custody during a media response"],
  ["56", "protects 56 runtime bytes"],
  ["67", "protects 67 runtime bytes"],
  ["68", "protects 68 runtime bytes"],
] as const;

const selected = process.env.PIRATE_ORDINARY_OUTAGE_CASE;
if (selected === undefined) {
  for (const [scenario, title] of cases) test("ordinary private playback outage " + title, { timeout: 75000 }, async t => {
    const name = "private playback outage " + title;
    const env: NodeJS.ProcessEnv = { ...process.env, PIRATE_ORDINARY_OUTAGE_CASE: scenario };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [
      "--test", "--test-isolation=none", "--test-reporter=tap", "--test-name-pattern=^" + name + "$",
      fileURLToPath(import.meta.url),
    ], { env, timeout: 70000 });
    // Never relay nested TAP, stacks, configuration paths or data URLs.
    let tap = "";
    child.stdout.on("data", chunk => { tap += chunk; });
    child.stderr.resume();
    const [code, signal] = await once(child, "close");
    const lines = tap.split("\n");
    const stages = [
      "Ordinary activation commands verified.",
      "Ordinary activation check failed.",
      "Ordinary outage fixture selected.",
      "Changed writer custody prevented serve.",
      "Ordinary boot initialized and served.",
      "Missing reader, stalled GET and wrong digest left the same site answering with Live closed.",
      "Lost reader and failed Bee read each required a fresh probe on the same application boot.",
      "Restart used a fresh boot and whole piece. Shutdown cancelled pending playback.",
      "Runtime path refused before serve.",
    ];
    for (const line of lines) {
      const stage = stages.find(text => line === "# " + text);
      if (stage) t.diagnostic(stage);
    }
    if (code !== 0) {
      const frame = tap.match(/\b(?:web2-launch|web2-playback-outage-ordinary|web2-release-verification-bounds\.test|linux-native-live-author)\.ts:\d+:\d+\b/);
      if (frame) t.diagnostic("First reported frame " + frame[0]);
    }
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert(lines.includes("ok 1 - " + name));
    for (const summary of ["tests 1", "pass 1", "fail 0", "cancelled 0", "skipped 0", "todo 0"])
      assert(lines.includes("# " + summary), summary);
    const count = (text: string) => lines.filter(line => line === "# " + text).length;
    assert.equal(count("Ordinary outage fixture selected."), 1);
    assert.equal(count("Ordinary activation commands verified."), 1);
    assert.equal(count("Ordinary boot initialized and served."), scenario === "68" ? 0 : scenario === "playback" ? 2 : 1);
    if (scenario === "68") assert.equal(count("Runtime path refused before serve."), 1);
    if (scenario === "playback") {
      assert.equal(count("Changed writer custody prevented serve."), 1);
      assert.equal(count("Restart used a fresh boot and whole piece. Shutdown cancelled pending playback."), 1);
    }
  });
} else {
  const entry = cases.find(([scenario]) => scenario === selected);
  assert(entry);
  const expected = "private playback outage " + entry[1];
  assert(process.execArgv.includes("--test-name-pattern=^" + expected + "$"));
  delete process.env.PIRATE_ORDINARY_OUTAGE_CASE;
  const caller = new URL("./web2-release-verification-bounds.test.ts", import.meta.url).href;
  const frozen = new URL("./fixtures/web2-playback-outage.ts", caller).href;
  const sibling = new URL("./fixtures/web2-playback-outage-ordinary.ts", caller).href;
  const author = new URL("../deploy/linux/private-live-author-launcher.ts", caller).href;
  const source = (code: string) => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) });
  let routed = 0;
  // Guard the in-process refusals before the caller links its static CLI import.
  registerHooks({ resolve(name, context, next) {
    if (context.parentURL === author) {
      if (name === "node:fs/promises") return source(
        'export * from "node:fs/promises"; export function realpath() { throw Error("installed lookup forbidden") }');
      if (name === "node:net") return source(
        'export * from "node:net"; export function connect() { throw Error("installed connection forbidden") }');
    }
    const result = next(name, context);
    if (result.url !== frozen) return result;
    assert(context.parentURL === caller && name === "./fixtures/web2-playback-outage.ts");
    routed++;
    return { shortCircuit: true, url: sibling };
  } });

  // Observe accepted streams without changing the peer or retaining payloads.
  const sessions: string[][] = [];
  subscribe("net.server.socket", message => {
    const { socket } = message as { socket: Socket & { server: Server } };
    const address = socket.server.address();
    if (typeof address !== "string" || !address.endsWith("/activation.sock")) return;
    const commands: string[] = [];
    sessions.push(commands);
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const end = 4 + pending.readUInt32BE();
        if (pending.length < end) break;
        const frame = JSON.parse(pending.toString("utf8", 4, end));
        pending = pending.subarray(end);
        commands.push(frame.command);
        assert(frame.id === commands.length);
        assert(frame.id === 1 ? frame.nonce === "" : /^[a-f0-9]{64}$/.test(frame.nonce));
      }
    });
    socket.once("close", () => assert.equal(pending.length, 0));
  });
  beforeEach(t => {
    assert("after" in t && t.name === expected);
    t.after(() => {
      // Let the caller's cleanup hooks finish even when the observation fails.
      try {
        assert.equal(routed, 1);
        if (selected === "playback") assert.deepEqual(sessions.shift(), ["bind"]);
        assert.equal(sessions.length, selected === "playback" ? 2 : 1);
        for (const commands of sessions) {
          assert.deepEqual(commands.slice(0, 2), ["bind", "custody"]);
          assert(commands.slice(2).every(command => command === "custody" || command === "ready"));
          assert.equal(commands.filter(command => command === "ready").length, Number(selected !== "68"));
        }
        t.diagnostic("Ordinary activation commands verified.");
      } catch {
        process.exitCode = 1;
        t.diagnostic("Ordinary activation check failed.");
      }
    });
  });
  await import(caller);
}
