import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSecureContext } from "node:tls";
import { promisify } from "node:util";
import {
  FIRST_PUBLIC_ADDRESS_WAIT_MS,
  inspectCommunityIngress,
  waitForFirstPublicAddress,
  type PublicIngress,
} from "../deploy/linux/public-ingress.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

// The listener is up at once, but until `ready` it has no certificate to offer.
// That is the state of a first start whose certificate is still being issued.
async function publicAddress(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "first-public-address-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authority = join(root, "data", "pki", "authorities", "local");
  await mkdir(authority, { recursive: true });
  const keyFile = join(root, "tls.key"), certFile = join(authority, "root.crt");
  await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
    "-subj", "/CN=community.test", "-addext", "subjectAltName=DNS:community.test",
    "-keyout", keyFile, "-out", certFile,
  ], { timeout: 10_000 });
  const context = createSecureContext({ key: await readFile(keyFile), cert: await readFile(certFile) });
  const state = { ready: false, communityId: "", handshakes: 0, requests: 0 };
  const server = createServer({
    SNICallback(_name, done) {
      state.handshakes++;
      if (state.ready) done(null, context);
      else done(new Error("certificate_pending"));
    },
  }, (_req, res) => {
    state.requests++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ communityId: state.communityId }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert(address && typeof address !== "string");
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin: `https://community.test:${address.port}`,
    upstream: "https://127.0.0.1:1",
    upstreamServerName: "upstream.test",
    upstreamCaFile: certFile,
    upstreamCaSha256: "0".repeat(64),
    executable: "/usr/bin/true",
    executableSha256: "0".repeat(64),
    configurationFile: join(root, "Caddyfile"),
    dataDirectory: join(root, "data"),
    httpPort: 80,
    httpsPort: address.port,
    tls: { kind: "local-fixture-ca" },
  };
  return { ingress, state };
}

const elapsed = async <T>(run: () => Promise<T>) => {
  const started = performance.now();
  return { value: await run(), ms: performance.now() - started };
};

test("the first public address wait returns at once, retries only an unready address and stops at 20 seconds", { timeout: 60_000 }, async (t) => {
  const communityId = "0x" + "42".repeat(32);
  assert.equal(FIRST_PUBLIC_ADDRESS_WAIT_MS, 20_000);

  const immediate = await publicAddress(t);
  Object.assign(immediate.state, { ready: true, communityId });
  const first = await elapsed(() => waitForFirstPublicAddress(immediate.ingress, communityId));
  assert.equal(first.value, true);
  assert.equal(immediate.state.requests, 1);
  assert.equal(immediate.state.handshakes, 1, "a ready address is read once, with no retry");

  // The application answered for another community. Waiting cannot fix that.
  immediate.state.communityId = "0x" + "43".repeat(32);
  assert.equal(await waitForFirstPublicAddress(immediate.ingress, communityId), false);
  assert.equal(immediate.state.requests, 2);

  const never = await publicAddress(t);
  const last = await elapsed(() => waitForFirstPublicAddress(never.ingress, communityId));
  assert.equal(last.value, false, "an unavailable address is reported, never thrown");
  assert(never.state.handshakes > 1);
  assert.equal(never.state.requests, 0, "certificate checking stays on");
  assert(last.ms >= 19_900 && last.ms < 21_000, `expected about 20 s, got ${last.ms} ms`);
});

// The real Wizard server, registrar handlers and chain. Only the installed host
// is scripted: its start reads a real HTTPS address as the installer does.
for (const scenario of [
  { name: "available at once", readyAfterMs: 0, budgetMs: undefined, registered: true },
  { name: "available after a delay", readyAfterMs: 1_500, budgetMs: undefined, registered: true },
  { name: "still unavailable", readyAfterMs: null, budgetMs: 1_000, registered: false },
]) test(`a public address ${scenario.name} ${scenario.registered ? "registers with the start" : "leaves a start that registers later"}`, { timeout: 90_000 }, async (t) => {
  const { ingress, state } = await publicAddress(t);
  const f = await hostedWizardFixture({
    scriptedInstallation: true,
    async observeStart(communityId) {
      state.communityId = communityId;
      if (scenario.readyAfterMs === 0) state.ready = true;
      else if (scenario.readyAfterMs !== null)
        setTimeout(() => { state.ready = true; }, scenario.readyAfterMs);
      await waitForFirstPublicAddress(ingress, communityId, undefined, scenario.budgetMs);
      return inspectCommunityIngress(ingress, communityId, true)
        .then(() => "running" as const, () => "unavailable" as const);
    },
  });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    view = await f.send("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.equal(f.applies(), 1);
    if (!scenario.registered) {
      assert.equal(view.observation?.state, "unavailable");
      assert.equal(f.redeemDeliveries(), 0);
      // The later path is unchanged: observe the start, then register once.
      view = await f.send("installation-observe", {});
      assert.equal(view.observation?.state, "running");
      view = await f.send("reconcile", {});
    } else assert.equal(view.observation?.state, "running");
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(f.applies(), 1);
  } finally {
    await f.close();
  }
});
