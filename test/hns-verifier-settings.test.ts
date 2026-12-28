// Runs the program as the operator does: private files in, one settings file
// out, then the real service on it. What can go wrong:
// - the published records belong to another certificate, name or address
// - a refused change damages or replaces the settings that work now
// - a file others can read, or an unexpected field, is accepted
// - a secret or a parser's quotation of one reaches the terminal
// - accepted settings do not start, or admit a caller without the certificate
// - a killed run leaves a file that blocks every later one
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";

const program = "deploy/linux/hns-verifier-service.ts";

function run(...args: string[]) {
  return new Promise<{ code: number; output: string }>(resolve => {
    execFile(process.execPath, [program, ...args], { timeout: 20_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }));
  });
}

test("one site's settings are made from its records, start the service and survive a refused change", { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hns-settings-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = await mkdtemp(join(root, "etc-"));
  const server = await sharedLeaf(root, "DNS:verifier.invalid", "verifier.invalid");
  const client = await sharedLeaf(root, "DNS:registrar.invalid", "registrar.invalid", undefined, "clientAuth");
  const first = await sharedLeaf(root, "DNS:club.example", "club.example");
  const second = await sharedLeaf(root, "DNS:club.example", "club.example");

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, "close");

  const secret = () => randomBytes(32).toString("hex");
  const keys = { requestKey: secret(), answerKey: secret() }, login = secret();
  const put = (name: string, value: unknown) => writeFile(join(dir, name),
    typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  const records = (leaf: typeof first, ipv4: string) => [`club.example. A ${ipv4}`,
    `_443._tcp.club.example. TLSA 3 1 1 ${leaf.allowedSpkiSha256[0]}`];
  const authorities = [{ ns: "ns1.example.", host: "192.0.2.53", port: 53 }];
  const site = { hnsRecords: records(first, "192.0.2.10"), authorities };
  const machine = { port, primary: { nodeUrl: "http://[::1]:12039/", credential: login },
    secondary: { nodeUrl: "http://127.0.0.1:12037/", credential: "no-password" } };
  await copyFile(server.tlsCertFile, join(dir, "server.pem"));
  await copyFile(server.tlsKeyFile, join(dir, "server.key"));
  await copyFile(client.tlsCertFile, join(dir, "client-ca.pem"));
  await copyFile(first.tlsCertFile, join(dir, "leaf.pem"));
  await put("keys.json", keys);
  await put("machine.json", machine);
  await put("site.json", site);

  const shown: string[] = [];
  const settings = async () => {
    const result = await run("--settings", dir);
    shown.push(result.output);
    return result;
  };
  const file = join(dir, "service.json");

  // A run that was killed before the file got its name.
  await put("service.next.json", "{");
  const made = await settings();
  assert.equal(made.code, 0, made.output);
  assert.deepEqual(JSON.parse(made.output), { hostname: "club.example", ipv4: "192.0.2.10",
    spkiSha256: first.allowedSpkiSha256[0], authorities, port });
  const good = await readFile(file, "utf8");

  const refused = async (name: string) => {
    const result = await settings();
    assert.deepEqual(result, { code: 1, output: `hns_settings_refused ${name}\n` });
    assert.equal(await readFile(file, "utf8"), good);
    assert.ok(!(await readdir(dir)).includes("service.next.json"));
  };
  for (const [name, wrong, right] of [
    ["leaf.pem", await readFile(second.tlsCertFile, "utf8"), await readFile(first.tlsCertFile, "utf8")],
    ["site.json", { ...site, hnsRecords: records(first, "192.0.2.300") }, site],
    ["site.json", { ...site, hnsRecords: [site.hnsRecords[0]] }, site],
    ["site.json", { ...site, hnsRecords: [...site.hnsRecords, "club.example. A 192.0.2.11"] }, site],
    ["site.json", { ...site, hnsRecords: ["other.example. A 192.0.2.10", site.hnsRecords[1]] }, site],
    ["site.json", { ...site, extra: true }, site],
    ["site.json", { ...site, authorities: [] }, site],
    ["keys.json", { ...keys, answerKey: keys.requestKey }, keys],
    ["keys.json", `{"requestKey":"${keys.requestKey}" oops`, keys],
    ["machine.json", { ...machine, secondary: { ...machine.secondary, nodeUrl: machine.primary.nodeUrl } }, machine],
    ["machine.json", { ...machine, secondary: { ...machine.secondary, nodeUrl: "http://192.0.2.1/" } }, machine],
  ] as const) {
    await put(name, wrong);
    // Whole-file rules belong to the service and are reported as its refusal.
    const reported = name === "keys.json" && typeof wrong !== "string" || name === "machine.json" ||
      name === "site.json" && "authorities" in wrong && !wrong.authorities.length ? "service.json" : name;
    await refused(reported);
    await put(name, right);
  }
  await chmod(join(dir, "keys.json"), 0o644);
  await refused("keys.json");
  await chmod(join(dir, "keys.json"), 0o600);

  const service = spawn(process.execPath, [program, file], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => service.kill("SIGKILL"));
  service.stdout.on("data", chunk => shown.push(String(chunk)));
  service.stderr.on("data", chunk => shown.push(String(chunk)));
  const ca = await readFile(server.tlsCertFile);
  const identity = { cert: await readFile(client.tlsCertFile), key: await readFile(client.tlsKeyFile) };
  const post = (options: Partial<typeof identity>) => new Promise<number>((resolve, reject) => {
    const wire = request({ ...options, ca, servername: "verifier.invalid", agent: false, host: "127.0.0.1", port,
      method: "POST", path: "/check", headers: { "content-type": "application/json" } }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    wire.on("error", reject);
    wire.end("{}");
  });
  let status = 0;
  for (let i = 0; i < 100 && !status; i++) status = await post(identity).catch(() => delay(100, 0));
  assert.equal(status, 403); // The certificate admits a caller, the keys still refuse it.
  await assert.rejects(post({}), /alert|reset|hang up/i);
  service.kill("SIGTERM");
  assert.deepEqual(await once(service, "exit"), [0, null]);

  // The same site on a new server: new address, certificate and records.
  await copyFile(second.tlsCertFile, join(dir, "leaf.pem"));
  await put("site.json", { ...site, hnsRecords: records(second, "192.0.2.20") });
  const moved = await settings();
  assert.equal(moved.code, 0, moved.output);
  assert.equal(JSON.parse(moved.output).ipv4, "192.0.2.20");
  assert.equal(await readFile(join(dir, "service.previous.json"), "utf8"), good);
  assert.notEqual(await readFile(file, "utf8"), good);

  for (const hidden of [keys.requestKey, keys.answerKey, login, "PRIVATE KEY"])
    assert.ok(!shown.join("").includes(hidden));
});
