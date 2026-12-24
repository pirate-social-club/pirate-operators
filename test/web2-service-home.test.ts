/** Failure modes written down before the code:
 * 1. A service whose HOME differs from its signed target still starts, and the
 *    operator meets the failure only after the handoff.
 * 2. A missing HOME, or one that differs only by a trailing slash, passes here
 *    but is refused later by the first Docker command.
 * 3. The refusal prints either HOME value, a stack or a setup code.
 * 4. The check reads some other HOME than the one this process received.
 * 5. A matching HOME, or a host without a signed HOME, is refused.
 * 6. An unsigned HOME is trusted.
 * 7. A refused start ends with 0, so systemd does not start the unit again.
 *
 * Each case starts the real service entry in its own process and controls the
 * environment that process receives. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";

const SERVICE = fileURLToPath(new URL("../deploy/linux/web2-service.ts", import.meta.url));
const SIGNED_HOME = "/fixture-signed-home";
const OTHER_HOME = "/fixture-other-home";
const REFUSAL =
  "web2_service_home_mismatch: this process did not receive the HOME that its signed target requires. " +
  "Set that exact value with Environment=HOME= in a drop-in for this unit only, then start it again. " +
  "An attended start needs the same value for its own unit. Do not change the signed policy.\n";

function anchor(keyId: string): { trust: TrustAnchor; privateKey: Uint8Array } {
  const keys = generateKeyPairSync("ed25519");
  return {
    trust: { keyId, spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") },
    privateKey: new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" })),
  };
}

/** The release record has another issuer, so a start that passes the HOME check
 * stops at release verification. That comes before the control lease. */
const PAST_HOME_CHECK = /record_issuer_mismatch/;

async function host(t: TestContext, policyBody: unknown, options: { afterSigning?: unknown; command?: string[] } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "web2-home-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const issuer = anchor("home-issuer"), other = anchor("home-other-issuer");
  const service = join(root, "service");
  await mkdir(join(service, "service-secrets"), { recursive: true, mode: 0o700 });
  if (policyBody !== undefined) {
    const bindingPolicy = signRecord(policyBody, issuer.trust, issuer.privateKey);
    if (options.afterSigning !== undefined) bindingPolicy.body = options.afterSigning;
    await writeFile(join(service, "service-secrets", "backend.json"),
      JSON.stringify({ bindingPolicy }), { mode: 0o600 });
  }
  const configurationFile = join(service, "web2-local-installation.json");
  await writeFile(configurationFile, JSON.stringify({
    schema: "pirate.web2-local-installation/1",
    release: signRecord({}, other.trust, other.privateKey),
    trust: issuer.trust,
    runtimeProfileFile: join(service, "unused.json"),
  }), { mode: 0o600 });

  return async (home: string | undefined) => {
    const [command, ...args] = [...(options.command ?? []), process.execPath, SERVICE, configurationFile];
    const child = spawn(command!, args, {
      env: { PATH: "/usr/bin:/bin", ...(home === undefined ? {} : { HOME: home }) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    try {
      const [code] = (await once(child, "close", { signal: AbortSignal.timeout(20_000) })) as [number | null];
      return { code, stdout, stderr };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  };
}

const signedTarget = (home: string) => ({ target: { environment: { HOME: home, PATH: "/usr/bin:/bin" } } });

test("a service that received another HOME stops with one fixed line and no setup code", async (t) => {
  const start = await host(t, signedTarget(SIGNED_HOME));
  for (const home of [OTHER_HOME, SIGNED_HOME + "/", "", undefined])
    assert.deepEqual(await start(home), { code: 1, stdout: "", stderr: REFUSAL }, JSON.stringify(home));
});

test("a service that received its signed HOME continues to release verification", async (t) => {
  const result = await (await host(t, signedTarget(SIGNED_HOME)))(SIGNED_HOME);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, PAST_HOME_CHECK);
  assert.doesNotMatch(result.stderr, /web2_service_home_mismatch/);
});

test("a host with no signed HOME to compare keeps its existing handling", async (t) => {
  for (const body of [undefined, {}, { target: {} }, { target: { environment: { PATH: "/usr/bin:/bin" } } }, signedTarget("")]) {
    const result = await (await host(t, body))(OTHER_HOME);
    assert.match(result.stderr, PAST_HOME_CHECK, JSON.stringify(body));
    assert.doesNotMatch(result.stderr, /web2_service_home_mismatch/);
  }
});

test("a HOME changed after signing is refused by its signature, not compared", async (t) => {
  const start = await host(t, signedTarget(SIGNED_HOME), { afterSigning: signedTarget(OTHER_HOME) });
  const result = await start(OTHER_HOME);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /record_signature_invalid/);
  assert.doesNotMatch(result.stderr, /web2_service_home_mismatch/);
});

test("an unusable signed boot parent stops the service before pairing without printing a path", async (t) => {
  const body = (nativeRuntimeDirectory: string) => ({ ...signedTarget(SIGNED_HOME), nativeRuntimeDirectory });
  for (const path of ["/var/lib/fixture/native", "/run/../var/lib/fixture", "/run/missing-" + t.name]) {
    const start = await host(t, body(path));
    const result = await start(SIGNED_HOME);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr,
      "web2_service_runtime_directory_invalid: the signed native runtime directory must be a private directory under /run owned by the service user. Check the host binding and mount before pairing.\n");
  }
  const changed = await host(t, body("/run/fixture"), { afterSigning: body("/var/lib/fixture") });
  assert.match((await changed(SIGNED_HOME)).stderr, /record_signature_invalid/);
});

test("a service that cannot open its Docker socket stops with an error", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "web2-socket-")));
  const socket = join(root, "s"), server = createServer().listen(socket);
  t.after(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  await once(server, "listening");
  await chmod(socket, 0o000);
  const body = { target: { ...signedTarget(SIGNED_HOME).target, socket } };
  // Root opens every socket, unless it gives up that right.
  const command = process.getuid!() === 0 ? ["setpriv", "--bounding-set=-dac_override"] : [];
  const result = await (await host(t, body, { command }))(SIGNED_HOME);
  assert.match(result.stderr, /^web2_docker_socket_access_denied: [^\n]*\n$/);
  assert.deepEqual([result.code, result.stdout], [1, ""]);
});
