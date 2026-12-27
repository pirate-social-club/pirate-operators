import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = new URL("../deploy/linux/web2-launch.ts", import.meta.url);
const fixture = new URL("./fixtures/author-startup-order.ts", import.meta.url);
const preload = (source: string) => "data:text/javascript," + encodeURIComponent(source);

// The inert module must actually evaluate. Neither author operation is allowed.
const inert = preload(`
  console.error("author intercepted");
  export function connectAuthor() { throw Error("unexpected connection"); }
  export function openAuthor() { throw Error("unexpected bind"); }
`);

// Observe the real failed lookup without letting another missing path stand in.
const localFiles = preload(`
  import { realpath } from "node:fs/promises";
  import { join } from "node:path";
  export * from "node:fs/promises";
  async function lookup(path) {
    if (path !== join(process.cwd(), "missing.json")) throw Error("unexpected configuration");
    try {
      await realpath(path);
    } catch (error) {
      if (error.code === "ENOENT" && error.syscall === "realpath" && error.path === path)
        console.error("missing local configuration");
      throw error;
    }
    throw Error("configuration unexpectedly present");
  }
  export { lookup as realpath };
`);

// Register before even the fixture's dependencies can link the ordinary entry.
const guard = preload(`
  import { registerHooks } from "node:module";
  const cli = ${JSON.stringify(cli.href)};
  const author = new URL("./private-live-author-launcher.ts", cli).href;
  const backend = new URL("./backend-state.ts", cli).href;
  registerHooks({
    load(url, context, next) {
      if (url === cli) console.error("CLI loading");
      if (url === author) throw Error("installed connector forbidden");
      return next(url, context);
    },
    resolve(name, context, next) {
      if (context.parentURL === backend && name === "node:fs/promises")
        return { shortCircuit: true, url: ${JSON.stringify(localFiles)} };
      const result = next(name, context);
      if (context.parentURL === cli && result.url === author)
        return { shortCircuit: true, url: ${JSON.stringify(inert)} };
      return result;
    }
  });
  console.error("guard registered");
`);

test("author interception precedes ordinary CLI startup through an inline type import", async t => {
  const tmp = process.env.TMPDIR;
  assert(tmp && tmp.startsWith("/"));
  const cwd = await mkdtemp(join(tmp, "author-startup-"));
  t.after(() => rmdir(cwd));
  const child = spawnSync(process.execPath, [
    "--import", guard, "--import", fixture.href, fileURLToPath(cli), join(cwd, "missing.json"),
  ], { cwd, env: {}, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL" });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 1);
  assert(child.stdout === "");
  const lines = child.stderr.trim().split("\n");
  assert.equal(lines.length, 6);
  assert(lines[0] === "guard registered" && lines[1] === "CLI loading" && lines[2] === "author intercepted");
  assert(lines[3] === "missing local configuration");
  const failure = JSON.parse(lines[4]!);
  assert(failure.event === "web2-launch-failed" && failure.phase === "preflight" &&
    failure.step === "configuration" && failure.error === "ENOENT");
  assert(lines[5] === "fixture body");
  t.diagnostic("The intercepted CLI refused the missing configuration before the fixture body ran.");
});
