// A fresh primary can need a decision before attendance. A retry could
// lose the selection, repeat preparation, accept a partial decision or
// reuse changed files. Exercise the real installer journal and ingress gate.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { composeHostIngress } from "../deploy/linux/web2-host-compose.ts";
import { hostComposeError, runHostCompose, type ComposeRequest } from "../deploy/linux/web2-host-compose-cli.ts";
import type { HostIdentities } from "../deploy/linux/web2-host-keys.ts";

async function compose(path: string) {
  const { facts, output }: ComposeRequest = JSON.parse(await readFile(path, "utf8"));
  if (existsSync(join(output, "receipt.json"))) return runHostCompose("compose", path);

  // Only exercise ingress for fresh files. No bootstrap, real machine ID,
  // registrar keys or service inputs are available to this fixture.
  const saved = JSON.parse(await readFile(join(output, "../../steps.json"), "utf8"));
  const identities: HostIdentities = saved.identities.identities;
  const ingress = await composeHostIngress(facts, identities, { identities, hostFingerprint: "8".repeat(64) });
  assert.equal(ingress.tls.kind, facts.primary ? "hns-primary" : "public-acme");
  return { files: { "provision.json": "f".repeat(64) }, review: {} };
}

for (const [mode, feature] of [["primary", "live"], ["ordinary", "live"], ["primary", "base"]]) {
  test(`first install order and recovery with ${mode} ${feature}`, { timeout: 30_000 }, async t => {
    const child = spawn("/usr/bin/python3", ["-I", "-B", "test/fixtures/web2-first-install.py", mode, feature]);
    t.after(() => { child.kill(); });
    const closed = once(child, "close");
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk; });
    const lines = createInterface({ input: child.stdout });
    for await (const line of lines) {
      const { request } = JSON.parse(line);
      const reply = await compose(request).catch(error => ({ error: hostComposeError(error) }));
      child.stdin.write(JSON.stringify(reply) + "\n");
    }
    assert.deepEqual(await closed, [0, null], errors);
  });
}
