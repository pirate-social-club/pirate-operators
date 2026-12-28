import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hash, type OperationLease } from "../deploy/linux/backend-state.ts";
import {
  type CommunityIngressInstallationProbe, inspectCommunityCapabilities, inspectCommunityHealth, inspectCommunityIngress,
  primaryReadback, primaryStartupGate, publicIngressFrom, renderPublicIngress, retainPublicIngress, startPublicIngress,
} from "../deploy/linux/public-ingress.ts";
import {
  checkPrimaryIngress, requirePrimaryAnswer, verifySharedBinding, HnsRedirectFault,
} from "../deploy/linux/shared-ingress.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { requirePrimaryResume } from "../deploy/linux/web2-service.ts";
import * as bootstrap from "../deploy/linux/web2-production-bootstrap.ts";
import { hostedOriginFixture, roles } from "./fixtures/web2-hosted-origin.ts";
import { selectHostTls } from "../deploy/linux/web2-host-compose.ts";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";

const h = {
  hnsHostname: "site.hns-test", tlsCertFile: "/manual/leaf", tlsKeyFile: "/manual/key",
  tlsCertSha256: "2".repeat(64), allowedSpkiSha256: ["3".repeat(64)],
};
const base = {
  schema: "pirate.linux-public-ingress/1", origin: "https://site.hns-test",
  upstream: "https://127.0.0.1:43443", upstreamServerName: h.hnsHostname,
  upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64),
  executable: "/tools/caddy", executableSha256: "1".repeat(64),
  configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy",
  httpPort: 80, httpsPort: 443,
};
const primary = { ...base, tls: { kind: "hns-primary", entrance: h } };
const communityId = "0x" + "42".repeat(32);

test("composed primary TLS waits for this listener's readback across an interrupted start", { timeout: 45000 }, async t => {
  const run = await lowPortNamespace(t, 30000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-ingress-low-ports.ts")),
    ["interrupted", "released"]);
});

// Run the primary's request guards, without TLS or a real application, in
// the pinned daemon. 127.0.0.2 represents a peer other than the verifier.
test("the same primary listener stays closed to members until its own readback succeeds", { timeout: 30000 }, async t => {
  const binary = process.env.PIRATE_CADDY_BINARY;
  assert(binary && process.env.PIRATE_CADDY_SHA256, "explicit_pinned_Caddy_required");
  assert.equal(hash(await readFile(binary)), process.env.PIRATE_CADDY_SHA256);
  const root = await mkdtemp(join(tmpdir(), "primary-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rendered = renderPublicIngress(primary);
  const guards = rendered.slice(rendered.indexOf("  @private path"), rendered.indexOf("  map {http.request.remote.host}"));
  assert(guards.includes("respond 404"));
  const client = "/.well-known/pirate-client.json";
  const installation = "/.well-known/pirate-community.json?nonce=fixture";
  const previous = primaryStartupGate(root);
  previous.release();
  t.after(() => previous.dispose());
  for (const interrupted of [true, false]) {
    const gate = primaryStartupGate(root);
    const reservation = createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as AddressInfo).port;
    const config = join(root, "Caddyfile");
    await writeFile(config, `{
  admin off
  persist_config off
  auto_https off
}
http://127.0.0.1:${port} {
${guards}  handle {
    respond 204
  }
}
`);
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    const child = spawn(binary, ["run", "--config", config, "--adapter", "caddyfile"], {
      cwd: root, env: { HOME: root, XDG_DATA_HOME: root, XDG_CONFIG_HOME: root },
      stdio: ["ignore", "ignore", "inherit", "ignore", "ignore", "ignore", "ignore", "ignore", gate.fd],
    });
    const exited = once(child, "exit");
    const read = (path: string, localAddress = "127.0.0.2", method = "GET") =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method, localAddress, agent: false,
          headers: { "X-Forwarded-For": "127.0.0.1" }, signal: AbortSignal.timeout(2000) }, res => {
          res.resume();
          res.once("end", () => resolve(res.statusCode));
        });
        req.once("error", reject);
        req.end();
      });
    try {
      for (let i = 0; ; i++) {
        try { assert.equal(await read(client, "127.0.0.1"), 204); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || i > 80 || child.exitCode !== null) throw error;
          await delay(40);
        }
      }
      assert.equal(await read(installation, "127.0.0.1"), 204);
      // The app matches the path literally. The query belongs to the challenge.
      for (const path of ["/.Well-known/pirate-client.json", "/.well-known/Pirate-community.json?nonce=fixture",
        "/.well-known/%70irate-client.json", "/.well-known%2Fpirate-community.json?nonce=fixture"])
        assert.equal(await read(path, "127.0.0.1"), 503, path);
      for (const path of ["/", client, installation, "/api/feed"]) assert.equal(await read(path), 503);
      assert.equal(await read("/", "127.0.0.1"), 503);
      assert.equal(await read(client, "127.0.0.1", "POST"), 503);
      if (interrupted) continue;
      gate.release();
      assert.throws(() => gate.release(), /primary_start_already_settled/);
      assert.equal(await read("/"), 204);
      assert.equal(await read("/api/feed"), 204);
      assert.equal(await read("/_operator"), 404);
      gate.dispose();
      assert.equal(await read("/"), 503);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      gate.dispose();
      assert.throws(() => gate.release(), /primary_start_already_settled/);
    }
  }
  previous.dispose();
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith(".primary-")), []);
});

test("the host must explicitly select one primary and preserve both redirect inequalities", () => {
  assert.equal(selectHostTls({}).kind, "public-acme");
  assert.deepEqual(selectHostTls({ primary: h }), primary.tls);
  assert.throws(() => selectHostTls({ primary: undefined }));
  assert.throws(() => selectHostTls({ primary: h, redirect: h }));
  assert.deepEqual(publicIngressFrom(primary), primary);
  for (const change of [
    { origin: "https://other.example" }, { upstreamServerName: "other.example" },
    { origin: base.origin + ":8443", httpsPort: 8443 }, { httpPort: 8080 }, { httpsPort: 8443 },
    { writer: {} }, { hnsRedirect: { ...h, hnsHostname: "other.example" } },
    { tls: { ...primary.tls, directory: "https://issuer.example" } },
    { tls: { ...primary.tls, kind: "local-fixture-ca" } },
    { tls: { ...primary.tls, kind: "public-acme", directory: "https://issuer.example" } },
    { tls: { kind: "hns-primary" } }, { tls: { kind: "unknown" } },
    ...[
      { hnsHostname: "site" }, { hnsHostname: "other.example" }, { tlsCertFile: h.tlsKeyFile },
      { tlsKeyFile: "/config/key" }, { tlsKeyFile: "/manual/../key" }, { tlsCertFile: "/manual/{$HOME}" },
      { tlsCertSha256: "bad" }, { allowedSpkiSha256: [] }, { allowedSpkiSha256: Array(1) },
      { allowedSpkiSha256: ["bad"] }, { allowedSpkiSha256: [...h.allowedSpkiSha256, ...h.allowedSpkiSha256] },
      { route: "/api" },
    ].map(change => ({ tls: { ...primary.tls, entrance: { ...h, ...change } } })),
  ]) assert.throws(() => publicIngressFrom({ ...primary, ...change }));
  const ordinary = { ...base, tls: { kind: "public-acme", directory: "https://issuer.example" } };
  assert.throws(() => publicIngressFrom({ ...ordinary, hnsRedirect: h }), /hns_redirect_loop_refused/);
  const pair = { ...ordinary, origin: "https://community.example", hnsRedirect: h };
  assert.throws(() => publicIngressFrom(pair), /shared_ingress_address_invalid/);
  assert.match(renderPublicIngress(ordinary), /acme_ca "https:\/\/issuer.example"/);
  const redirect = renderPublicIngress({ ...pair, upstreamServerName: "community.example" });
  assert.match(redirect, /redir @canonical https:\/\/community.example\{uri\} 308/);
  assert.match(redirect, /Cache-Control "no-store"\s+-Set-Cookie\s+}\s+redir https:\/\/community.example\/ 302/);
});

test("bootstrap projects only the matching host primary into the Wizard across reload", async t => {
  // Live bootstrap refuses this ingress before creating the Wizard. Exercise
  // the same projection on synthetic policy data without opening TLS files.
  assert("wizardPrimaryChoice" in bootstrap && typeof bootstrap.wizardPrimaryChoice === "function");
  const project = bootstrap.wizardPrimaryChoice;
  const f = await hostedOriginFixture(t);
  const installationId = f.inputs.hostInstallationId!;
  const policy = { installationId, graph: { installationId }, origin: base.origin, ingress: publicIngressFrom(primary) };
  const primaryChoice = project(policy, installationId);
  const expected = { hostnameMode: "hns-primary", hostname: "site.hns-test" };
  assert.deepEqual(primaryChoice, expected);
  assert.throws(() => project(policy, "other-host"), /production_install_binding_changed/);
  assert.throws(() => project({ ...policy, graph: { installationId: "other-host" } }, installationId),
    /production_install_binding_changed/);
  assert.throws(() => project({ ...policy, origin: "https://other.example" }, installationId), /hns_primary_selection_invalid/);
  const ingress = { ...policy.ingress, hnsRedirect: h };
  assert.throws(() => project({ ...policy, ingress }, installationId), /hns_primary_selection_invalid/);
  const ordinary = publicIngressFrom({ ...base, tls: { kind: "public-acme", directory: "https://issuer.example" } });
  assert.equal(project({ ...policy, ingress: ordinary }, installationId), undefined);
  const redirect = { ...ordinary, hnsRedirect: { ...h, hnsHostname: "redirect.example" } };
  assert.equal(project({ ...policy, ingress: redirect }, installationId), undefined);

  const host = { hostedOrigin: undefined, primaryChoice };
  const setup = await f.open(host);
  const view = setup.snapshot();
  assert("primaryChoice" in view);
  assert.deepEqual(view.primaryChoice, expected);
  const saved = await setup.send("identity-save", { revision: view.revision, name: "Studio" });
  assert("primaryChoice" in saved);
  assert.deepEqual(saved.primaryChoice, expected);
  const journal = await readFile(f.journal);
  const reopened = await f.open(host);
  const { view: reload } = reopened.snapshotWithTime();
  assert("primaryChoice" in reload && typeof reload.primaryChoice === "object");
  assert.deepEqual(reload.primaryChoice, expected);
  await assert.rejects(reopened.sendWithTime("prepare", { revision: reload.revision, ...roles, ...reload.primaryChoice }),
    { code: "hns_primary_trust_unavailable", status: 503 });
  assert.deepEqual(await readFile(f.journal), journal);
  assert.deepEqual([f.attempts, f.pins, f.preparations, f.drafts], [[], [], [], []]);
  assert.equal(Object.hasOwn((await f.open()).snapshot(), "primaryChoice"), false);
});

test("one guarded site proxies documents and API with separate upstream trust", () => {
  const config = renderPublicIngress(primary);
  assert.match(config, /# signed ingress [a-f0-9]{64}\n  auto_https off/);
  assert.match(config, /"https:\/\/site.hns-test" \{\n  tls \/proc\/self\/fd\/3 \/proc\/self\/fd\/4 \{\n    protocols tls1.3/);
  assert(config.includes('tls.server_name}.matches("(?i)^site[.]hns-test$")'));
  assert(config.includes('hostport}.matches("(?i)^site[.]hns-test(:443)?$")'));
  assert.match(config, /handle @wrongAuthority \{\s+respond 421/);
  assert.match(config, /@private path \/_operator \/_operator\/\*\s+handle @private \{\s+respond 404/);
  assert.equal(config.match(/reverse_proxy /g)?.length, 1);
  assert.match(config, /handle \{\s+encode @compressible zstd gzip\s+reverse_proxy "https:\/\/127.0.0.1:43443"/);
  assert(config.includes('header_up Host "site.hns-test"'));
  assert(config.includes("header_up -X-Forwarded-*"));
  assert(config.includes('tls_trust_pool file "/proc/self/fd/5"\n        tls_server_name "site.hns-test"'));
  assert.match(config, /http:\/\/:80 \{\s+respond 421\s+}\n$/);
  assert.doesNotMatch(config, /redir |acme|tls internal|\/manual\//);
  for (const change of [{ tlsCertFile: "/manual/other" }, { tlsKeyFile: "/manual/other" },
    { tlsCertSha256: "4".repeat(64) }, { allowedSpkiSha256: ["4".repeat(64)] }]) {
    assert.notEqual(renderPublicIngress({ ...base, tls: { ...primary.tls, entrance: { ...h, ...change } } }), config);
  }
});

test("initial load, reuse, status and restart reopen primary inputs and never fall back", async () => {
  const directory = await mkdtemp(join(tmpdir(), "primary-ingress-"));
  try {
    const tlsCertFile = join(directory, "leaf");
    const entrance = { ...h, tlsCertFile, tlsKeyFile: join(directory, "key") };
    const p = publicIngressFrom({ ...base, tls: { ...primary.tls, entrance } });
    const policy = {
      origin: p.origin, ingress: p, graph: { tls: {}, applicationBindings: [], actors: [], secretBindings: [], stateRoots: {} },
      currentAdmissionFile: "/state/admission", target: { allowedReadOnlyRoots: [], allowedWritableRoots: [], containers: [] },
    } as unknown as Web2RuntimeBindingPolicy;
    const changed = (error: unknown) => error instanceof Error && !(error instanceof HnsRedirectFault) &&
      error.message.startsWith("hns_tls_cert_changed");
    const lease = { directory: "/lease", assertHeld: async () => {}, record: async () => assert.fail() } as unknown as OperationLease;
    await assert.rejects(verifySharedBinding(p, policy, undefined, [directory]), /shared_ingress_tls_exposed/);
    await assert.rejects(verifySharedBinding(p, policy), { code: "ENOENT" });
    await writeFile(tlsCertFile, "unverified", { mode: 0o600 });
    await assert.rejects(verifySharedBinding(p, policy, undefined, [], "restart"), changed);
    await assert.rejects(retainPublicIngress(p, lease), changed);
    await assert.rejects(startPublicIngress(p, lease, async () => assert.fail()), changed);
    let stopped = 0;
    const stop = async () => { stopped++; };
    await assert.rejects(checkPrimaryIngress(p, stop), changed);
    await writeFile(tlsCertFile, "");
    await assert.rejects(checkPrimaryIngress(p, stop), /hns_tls_cert_file_invalid/);
    await assert.rejects(checkPrimaryIngress(p, async () => { throw Error("custody_retained"); }), /custody_retained/);
    assert.equal(stopped, 2);
    for (const read of [inspectCommunityHealth(p), inspectCommunityCapabilities(p),
      inspectCommunityIngress(p, communityId, true)]) {
      await assert.rejects(read, /hns_primary_trust_unavailable/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a redirect, changed peer, fixture or different community or origin never proves the site", () => {
  const p = publicIngressFrom(primary), peer = hash("synthetic DER");
  const answer = { schema: "pirate.community-client-config/1", communityId, canonicalOrigin: p.origin };
  const response = { status: 200, peerCertSha256: peer, headers: {}, body: JSON.stringify(answer) };
  requirePrimaryAnswer(p, communityId, peer, response);
  for (const change of [
    { status: 302 }, { status: 503 }, { headers: { location: p.origin } }, { peerCertSha256: h.tlsCertSha256 },
    { body: "{}" }, { body: "invalid" },
    ...[{ fixture: true }, { communityId: "0x" + "43".repeat(32) }, { canonicalOrigin: "https://other.example" }]
      .map(fields => ({ body: JSON.stringify({ ...answer, ...fields }) })),
  ]) assert.throws(() => requirePrimaryAnswer(p, communityId, peer, { ...response, ...change }));
});

test("fresh enrollment evidence selects the primary proof even when the plan predates registration", () => {
  const p = publicIngressFrom(primary);
  const probe = {
    enrollmentId: "0x" + "11".repeat(32), generation: 1,
    configuration: { communityId, app: { origin: p.origin } },
  } as CommunityIngressInstallationProbe;
  const authorization = {
    schema: "pirate.linux-web2-installation-authorization/1" as const,
    enrollmentId: probe.enrollmentId, configurationSha256: canonicalDigest(probe.configuration),
  };
  const registered = {
    schema: "pirate.linux-web2-enrollment-evidence/1",
    transactionHash: `0x${"21".repeat(32)}`, registrationBlockHash: `0x${"22".repeat(32)}`,
  } as const;
  assert.deepEqual(primaryReadback(p, communityId, authorization, probe), { kind: "installation", probe });
  assert.deepEqual(primaryReadback(p, communityId, registered, probe), { kind: "client" });
  assert.deepEqual(primaryReadback(p, communityId, registered), { kind: "client" });
  assert.throws(() => primaryReadback(p, communityId, { ...registered, transactionHash: "0x" }, probe));
  for (const evidence of [undefined, authorization])
    assert.throws(() => primaryReadback(p, communityId, evidence), /hns_primary_evidence_required/);
  for (const change of [
    { enrollmentId: "0x12" as const }, { configurationSha256: "0".repeat(64) },
  ]) assert.throws(() => primaryReadback(p, communityId, { ...authorization, ...change }, probe));
  assert.throws(() => primaryReadback(p, "0x" + "43".repeat(32), authorization, probe));
  assert.throws(() => primaryReadback({ ...p, origin: "https://other.example" }, communityId, authorization, probe));
  assert.throws(() => primaryReadback(p, communityId, authorization, { ...probe, generation: 2 }));
});

test("only an unstarted primary can return to setup without a running observation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "primary-resume-"));
  try {
    await requirePrimaryResume(directory, false, null);
    await requirePrimaryResume(directory, false, "prepared");
    await assert.rejects(requirePrimaryResume(directory, true, "prepared"), /hns_primary_resume_refused/);
    for (const state of ["starting", "unavailable"] as const)
      await assert.rejects(requirePrimaryResume(directory, false, state), /hns_primary_resume_refused/);
    await writeFile(join(directory, "web2-start-intent.json"), "null", { mode: 0o600 });
    for (const state of [null, "prepared"] as const)
      await assert.rejects(requirePrimaryResume(directory, false, state), /hns_primary_resume_refused/);
    await requirePrimaryResume(directory, false, "running");
    // A validated intent with containers created before the power cut needs
    // setup to confirm the return. A missing or malformed intent still fails.
    const plan = { planId: "plan", planDigest: "1".repeat(64), installationId: "site" };
    const waiting = { ...plan, state: "unavailable" as const, reason: "original_resources_not_running" };
    await assert.rejects(requirePrimaryResume(directory, false, waiting));
    await writeFile(join(directory, "web2-start-intent.json"), JSON.stringify({ ...plan, targetDigest: "2".repeat(64) }));
    await requirePrimaryResume(directory, false, waiting);
    await assert.rejects(requirePrimaryResume(directory, false, { ...waiting, planId: "different" }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
