// Imported before the unchanged data: preload. Never load the fixture or CLI here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import Module, { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const cli = new URL("../../deploy/linux/web2-launch.ts", import.meta.url).href;
const connector = new URL("./private-live-author-launcher.ts", cli).href;
const child = process.argv[1] && pathToFileURL(process.argv[1]).href === cli;
const arm = process.env.OUTAGE_ARM ?? "early";
const events: string[] = [];
const install = Module.registerHooks;
const source = (code: string) => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) });
const self = JSON.stringify(import.meta.url);
let runtime = "";

// Also guard the in-process negative controls. Neither an unexpected path nor
// a direct connection from the installed connector may reach the host.
install({ resolve(name, context, next) {
  if (context.parentURL === connector) {
    if (name === "node:fs/promises") return source(
      'export * from "node:fs/promises"; export { lookup as realpath } from ' + self);
    if (name === "node:net") return source(
      'export * from "node:net"; export function connect() { throw Error("installed connection forbidden") }');
  }
  return next(name, context);
} });

export async function lookup(path: string) {
  assert(child && arm === "late");
  assert.equal(path, "/run/pirate-live-author/fixture-web2-installation/author.sock");
  events.push("installed lookup");
  const absent = join(runtime, "missing.sock");
  try {
    await realpath(absent);
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    assert(e.code === "ENOENT" && e.syscall === "realpath" && e.path === absent);
    events.push("realpath ENOENT");
    throw error;
  }
  assert.fail("expected an absent socket");
}

export async function connectAuthor(id: string) {
  assert.equal(id, "fixture-web2-installation");
  const absent = arm === "absent";
  const endpoint = join(runtime, absent ? "missing.sock" : "activation.sock");
  events.push("connect");
  const socket = connect(endpoint);
  if (absent) {
    try {
      await once(socket, "connect");
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { address?: string };
      assert(e.code === "ENOENT" && e.syscall === "connect" && e.address === endpoint);
      events.push("connect ENOENT");
      throw error;
    }
    socket.destroy();
    assert.fail("absent endpoint accepted a connection");
  }
  return { socket, check: async () => {} };
}

if (child) {
  const path = process.argv[2]!;
  const input = readFileSync(path);
  runtime = JSON.parse(input.toString()).privateRuntimeDirectory;
  assert(runtime.startsWith(process.env.PIRATE_TEST_RUN_PARENT + "/"));
  const boots = () => readdirSync(runtime).filter(name => name.startsWith("boot-"));
  const seen = new Set(boots());
  // Observe the original registration without changing the hook or its arguments.
  Module.registerHooks = options => {
    const hooks = install(options);
    events.push("fixture registered");
    return hooks;
  };
  syncBuiltinESMExports();
  install({ resolve(name, context, next) {
    const result = next(name, context);
    if (context.parentURL !== cli || result.url !== connector) return result;
    events.push("resolved");
    if (arm === "late") return result;
    return source("export * from " + JSON.stringify(connector) + "; export { connectAuthor } from " + self);
  } });
  if (arm !== "late") events.push("activation registered");
  process.once("exit", code => {
    const added = boots().filter(name => !seen.has(name));
    const files = added.length === 1 ? readdirSync(join(runtime, added[0]!)) : [];
    const record = {
      arm, code, events, path, argv: process.execArgv, runtime,
      digest: createHash("sha256").update(input).digest("hex"),
      initialize: files.includes("initialize-readback.json"), serve: files.includes("serve-readback.json"),
    };
    appendFileSync(process.env.OUTAGE_TRACE!, JSON.stringify(record) + "\n", { mode: 0o600 });
  });
}
