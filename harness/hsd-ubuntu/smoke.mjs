// Regtest readback adapted from 8a594b95eea40d264be7fa8672f8ef1736e3303c.
// The network namespace, disposable home and outer timeout belong to build.sh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const root = process.cwd() + "/extracted/opt";
const hsd = root + "/hsd/src";
const load = createRequire(hsd + "/package.json");
const prefix = process.env.HOME;
assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
assert.notEqual(process.getuid(), 0);
assert.equal(process.execPath, root + "/node/bin/node");
assert.equal(process.version, "v24.18.1");
assert.equal(process.versions.modules, "137");
assert.equal(load("./package.json").version, "8.0.0");
load("./lib/node/fullnode");
assert.equal(load("bcrypto/lib/sha256").native, 2);
for (const name of ["bcrypto", "bdb", "goosig", "unbound"]) {
  const dir = hsd + "/node_modules/" + name + "/build/Release";
  const files = fs.readdirSync(dir).filter((file) => file.endsWith(".node"));
  assert.equal(files.length, 1);
  load(dir + "/" + files[0]);
}

// Record the actual shared libraries for comparison with a future target.
// The archive intentionally relies on Ubuntu for these.
const libraries = new Set();
for (const row of fs.readFileSync("/proc/self/maps", "utf8").split("\n")) {
  const [, perms, , , , path] = row.split(/\s+/);
  if (perms?.includes("x") && path?.includes(".so")) libraries.add(path);
}
assert.ok(libraries.size > 0);
for (const path of [...libraries].sort()) {
  const digest = createHash("sha256").update(fs.readFileSync(path)).digest("hex");
  console.log(digest, path.split("/").at(-1));
}

function checkSockets() {
  let http = false;
  for (const file of ["tcp", "tcp6", "udp", "udp6"]) {
    const rows = fs.readFileSync("/proc/net/" + file, "utf8").trim().split("\n").slice(1);
    for (const row of rows) {
      const [, local, , state] = row.trim().split(/\s+/);
      if (file.startsWith("tcp") && state !== "0A") continue;
      const [address, port] = local.split(":");
      assert.equal(address, file.endsWith("6") ? "00000000000000000000000001000000" : "0100007F");
      if (file === "tcp" && parseInt(port, 16) === 12037) http = true;
    }
  }
  assert.ok(http);
}

const loopback = "127.0.0.1";
const child = spawn(process.execPath, [
  "--no-global-search-paths", hsd + "/bin/hsd", "--network=regtest",
  "--memory=false", "--prefix=" + prefix, "--prune=true", "--checkpoints=false",
  "--no-wallet=true", "--listen=false", "--upnp=false", "--host=" + loopback,
  "--http-host=" + loopback, "--http-port=12037", "--ns-host=" + loopback,
  "--rs-host=" + loopback, "--cors=false", "--log-file=false", "--log-level=warning",
  "--only=" + loopback,
], { stdio: "ignore", timeout: 60000, killSignal: "SIGKILL" });
const exit = once(child, "exit");
const request = (path) => fetch("http://" + loopback + ":12037/" + path, {
  redirect: "error", signal: AbortSignal.timeout(5000),
});
try {
  let response;
  for (let attempt = 0; attempt < 40; attempt++) {
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    try {
      response = await request("");
      break;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
      await sleep(500);
    }
  }
  assert.equal(response?.status, 200);
  const { network, version, chain, pool } = await response.json();
  assert.equal(network, "regtest");
  assert.equal(version, "8.0.0");
  assert.equal(chain.options.spv, false);
  assert.equal(chain.options.prune, true);
  assert.equal(pool.public.listen, false);
  assert.equal(pool.inbound, 0);
  assert.equal(pool.outbound, 0);
  assert.equal(chain.height, 0);
  assert.match(chain.tip, /^[0-9a-f]{64}$/);
  const block = await request("block/" + chain.tip);
  assert.equal(block.status, 200);
  assert.equal((await block.json()).hash, chain.tip);
  assert.equal((await request("wallet")).status, 404);
  checkSockets();
  const maps = fs.readFileSync("/proc/" + child.pid + "/maps", "utf8");
  for (const name of ["bcrypto", "bdb"]) {
    assert.ok(maps.includes(hsd + "/node_modules/" + name + "/build/Release/"), name);
  }
  assert.ok(child.kill("SIGINT"));
  assert.deepEqual(await exit, [0, null]);
  const paths = fs.readdirSync(prefix, { recursive: true });
  assert.ok(paths.some((path) => path.endsWith("/CURRENT")));
  assert.ok(!paths.some((path) => /(^|\/)wallet(\.|\/|$)/.test(path)));
  console.log("Offline regtest passed with a pruned database, zero peers and no wallet.");
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
