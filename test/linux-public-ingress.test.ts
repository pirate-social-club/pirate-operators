import assert from "node:assert/strict";
import { once } from "node:events";
import { connect as tcpConnect, createServer as tcpServer, type Socket } from "node:net";
import test from "node:test";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  hash,
  processIdentity,
  type ProcessIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  INSTALLATION_INGRESS_WAIT_MS,
  REGISTERED_INDEX_CATCHUP_PROBE_TIMEOUT_MS,
  REGISTERED_INDEX_CATCHUP_WAIT_MS,
  REGISTERED_INGRESS_WAIT_MS,
  renderPublicIngress,
  retainPublicIngress,
  startPublicIngress,
  waitForCommunityIngress,
  type CommunityIngressWaitObservation,
} from "../deploy/linux/public-ingress.ts";
import {
  publishingActivationAdmissionBufferMs,
  publishingActivationStartAdmissionBufferMs,
} from "../deploy/linux/web2-local-installation.ts";
import { web2RequestTimeoutMs } from "../packages/community-setup/web2-request-timeout.ts";
import { leaseDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import { ingressFixture } from "./fixtures/linux-web2-installation.ts";

test("public ACME requires an explicit issuer and accepts an optional contact", () => {
  const tls = {
    kind: "public-acme",
    directory: "https://acme-v02.api.letsencrypt.org/directory",
  };
  const input = {
    schema: "pirate.linux-public-ingress/1",
    origin: "https://community.example",
    upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example",
    upstreamCaFile: "/config/root.pem",
    upstreamCaSha256: "0".repeat(64),
    executable: "/tools/caddy",
    executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile",
    dataDirectory: "/state/caddy",
    httpPort: 80,
    httpsPort: 443,
    tls,
  };
  const withoutContact = renderPublicIngress(input);
  assert(withoutContact.includes(`\n  acme_ca "${tls.directory}"\n`));
  assert.doesNotMatch(withoutContact, /\n  email /);
  const contact = "operator@example.com";
  const withContact = renderPublicIngress({
    ...input,
    tls: { ...tls, email: contact },
  });
  assert.equal(withContact, withoutContact.replace(
    `acme_ca "${tls.directory}"`,
    `acme_ca "${tls.directory}"\n  email "${contact}"`,
  ));
  assert.throws(
    () => renderPublicIngress({ ...input, tls: { ...tls, email: "" } }),
    /explicit_acme_issuer_required/,
  );
  assert.throws(
    () => renderPublicIngress({ ...input, tls: { ...tls, directory: "http://acme.example" } }),
    /explicit_acme_issuer_required/,
  );
});

// The native launcher verifies and initializes real storage after Docker start.
// Its TLS listener must become ready without repeating any installation action.
test("native startup waits for the exact HTTPS community and refuses changed authority, identity or trust", { timeout: 20000 }, async () => {
  const f = await ingressFixture(), communityId = "0x" + "42".repeat(32);
  let refreshes = 0;
  const current = async () => { await f.lease.assertHeld(); refreshes++; };
  try {
    f.setCommunityResponse(503);
    const ready = setTimeout(() => f.setCommunityResponse(200, communityId), 500);
    let readyObs: CommunityIngressWaitObservation | undefined;
    try { readyObs = await waitForCommunityIngress(f.ingress, communityId, current); }
    finally { clearTimeout(ready); }
    assert(readyObs);
    assert.equal(readyObs.outcome, "ready");
    assert(readyObs.retryable.applicationBootPending >= 1);
    assert.equal(readyObs.last?.class, "ready");
    assert.equal(readyObs.last?.httpStatus, 200);
    assert.equal(readyObs.last?.tlsEstablished, true);
    assert(f.requests() >= 2);
    assert(refreshes >= 3, "authority is checked during waiting and after success");
    const observedReadyRequests = f.requests();
    f.setCommunityResponse(200, "0x" + "43".repeat(32));
    let mismatchObs: CommunityIngressWaitObservation | undefined;
    await assert.rejects(waitForCommunityIngress(f.ingress, communityId, current, undefined, { observe: (o) => { mismatchObs = o; } }), /actual_application_community_changed/);
    assert(mismatchObs);
    assert.equal(mismatchObs.outcome, "error");
    assert.equal(mismatchObs.last?.class, "nonretryable");
    assert.equal(mismatchObs.last?.httpStatus, 200);
    assert.equal(mismatchObs.last?.tlsEstablished, true);
    assert.equal(f.requests(), observedReadyRequests + 1, "a different community is never retried");
    f.setCommunityResponse(403);
    const beforeDenied = f.requests();
    await assert.rejects(waitForCommunityIngress(f.ingress, communityId, current), /application_readback_unavailable/);
    assert.equal(f.requests(), beforeDenied + 1, "an authorization refusal is never retried");
    f.setCommunityResponse(503);
    const beforeRevocation = f.requests();
    let checks = 0;
    await assert.rejects(waitForCommunityIngress(f.ingress, communityId, async () => {
      await current();
      if (++checks === 2) throw Error("original_authority_revoked");
    }), /original_authority_revoked/);
    assert.equal(f.requests(), beforeRevocation + 1);
    f.setCommunityResponse(200, communityId);
    f.replaceUpstreamTrust(false);
    const beforeBadTrust = f.requests();
    let tlsObs: CommunityIngressWaitObservation | undefined;
    await assert.rejects(waitForCommunityIngress(f.ingress, communityId, current, undefined, { observe: (o) => { tlsObs = o; } }));
    assert(tlsObs);
    assert.equal(tlsObs.outcome, "error");
    assert.equal(tlsObs.last?.class, "nonretryable");
    assert.equal(tlsObs.last?.httpStatus, null);
    assert.equal(tlsObs.last?.tlsEstablished, false);
    assert.equal(f.requests(), beforeBadTrust, "an untrusted TLS peer never reaches the application");
    f.replaceUpstreamTrust(true);
    f.setApplicationHandler(() => {});
    let silentObs: CommunityIngressWaitObservation | undefined;
    let silentChecks = 0;
    await assert.rejects(waitForCommunityIngress(f.ingress, communityId, async () => {
      await current();
      if (++silentChecks === 2) throw Error("silent_upstream_probe_complete");
    }, undefined, { observe: (o) => { silentObs = o; } }), /silent_upstream_probe_complete/);
    assert(silentObs);
    assert.equal(silentObs.outcome, "error");
    assert.equal(silentObs.retryable.silentUpstream, 1);
    assert.equal(silentObs.last?.class, "silent_upstream");
    assert.equal(silentObs.last?.socketTimeoutObserved, true);
    assert.equal(silentObs.last?.tlsEstablished, true);
    assert.equal(silentObs.last?.httpStatus, null);
    assert(silentObs.elapsedMs >= 5000 && silentObs.elapsedMs < 10000);
    await mkdir(".local/linux-web2-installation", { recursive: true });
    await writeFile(".local/linux-web2-installation/startup-readiness.json", JSON.stringify({ realTLS: true, observedReadyRequests, identityMismatchRefused: true, authorizationRefused: true, revokedWhileWaiting: true, untrustedTLSRefused: true, silentUpstreamClassified: true, ingressWaitDiagnostic: { ready: readyObs, identityMismatch: mismatchObs, untrustedTLS: tlsObs, silentUpstream: silentObs }, installationActionsRepeated: 0, scope: "HTTPS protocol fixture, not installed journey acceptance" }) + "\n");
  } finally { await f.close(); }
});

test("Web2 Caddy uses verified upstream TLS, exact Host, private-route refusal and persistent TLS on restart", async (t) => {
  const f = await ingressFixture();
  const candidatePorts = [f.ingress.httpPort, f.ingress.httpsPort];
  // The origin is fixed before startup. Neither port can go to a sibling
  // fixture, including while Caddy is stopped between the two starts.
  const checkReserved = () => assert.rejects(async () => {
    const competing = await leaseDistinctLoopbackPorts(1, { candidatePorts });
    await competing.release();
  }, /distinct_loopback_ports_exhausted/);
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  try {
    await checkReserved();
    await retainPublicIngress(f.ingress, f.lease);
    await f.preflight();
    edge = await startPublicIngress(f.ingress, f.lease, () =>
      f.lease.assertHeld(),
    );
    await f.ready();
    const originalCA = hash(await readFile(f.rootCertificate));
    const response = await f.call("/api/public/community", {
      headers: {
        Host: new URL(f.ingress.origin).host,
        Forwarded: "host=attacker.test",
        "X-Forwarded-Host": "attacker.test",
        "X-Forwarded-Proto": "http",
        "X-Forwarded-For": "203.0.113.9",
        "CF-Connecting-IP": "203.0.113.9",
        "X-Pirate-Native-Request": "forged",
        "X-Pirate-Readback-Key": "forged",
        "X-Pirate-Private-Forwarder": "forged",
      },
    });
    assert.equal(response.status, 200);
    const actual = JSON.parse(response.body) as {
      headers: Record<string, string | undefined>;
    };
    assert.equal(actual.headers.host, new URL(f.ingress.origin).host);
    for (const header of [
      "forwarded",
      "cf-connecting-ip",
      "x-pirate-native-request",
      "x-pirate-readback-key",
      "x-pirate-private-forwarder",
    ])
      assert.equal(actual.headers[header], undefined, header);
    assert.equal(actual.headers["x-pirate-setup-peer"], "loopback");
    const attemptedSpoof = await f.call("/api/public/community", {
      localAddress: "127.0.0.2",
      headers: {
        Host: new URL(f.ingress.origin).host,
        "X-Pirate-Setup-Peer": "loopback",
        "X-Forwarded-For": "127.0.0.1",
      },
    });
    assert.equal(attemptedSpoof.status, 200);
    assert.equal(JSON.parse(attemptedSpoof.body).headers["x-pirate-setup-peer"], "external");
    assert.notEqual(actual.headers["x-forwarded-for"], "203.0.113.9");
    assert.notEqual(actual.headers["x-forwarded-host"], "attacker.test");
    assert.notEqual(actual.headers["x-forwarded-proto"], "http");
    const before = f.requests();
    assert.equal((await f.call("/_operator/readback/private")).status, 404);
    assert.equal(
      (await f.call("/", { headers: { Host: "attacker.test" } })).status,
      421,
    );
    assert.equal(
      f.requests(),
      before,
      "private/wrong-host request must not reach upstream",
    );
    f.replaceUpstreamTrust(false);
    assert.equal(
      (await f.call()).status,
      502,
      "untrusted upstream must fail closed",
    );
    f.replaceUpstreamTrust(true);
    await f.ready();
    const first = edge.identity;
    assert.deepEqual(await edge.stop(), { code: 0, signal: null });
    edge = undefined;
    assert.equal(await processIdentity(first.hostPid), null);
    await checkReserved();
    edge = await startPublicIngress(f.ingress, f.lease, () =>
      f.lease.assertHeld(),
    );
    await f.ready();
    assert.equal(
      hash(await readFile(f.rootCertificate)),
      originalCA,
      "ordinary restart retains certificate authority",
    );
    await assert.rejects(
      retainPublicIngress(
        { ...f.ingress, origin: "https://other.test:" + f.ingress.httpsPort },
        f.lease,
      ),
      /original_ingress_configuration_changed/,
    );
    await writeFile(
      join(f.root, "proof.json"),
      JSON.stringify({
        schema: "pirate.ingress-test/1",
        binarySha256: f.ingress.executableSha256,
        originalCA,
        first,
        second: edge.identity,
        actualHTTPS: true,
        wrongHostRefused: true,
        badUpstreamTLSRefused: true,
        restartCAUnchanged: true,
      }) + "\n",
      { mode: 0o600 },
    );
    t.diagnostic("Actual TLS/restart evidence: " + f.root);
  } finally {
    try {
      await edge?.stop();
    } finally {
      await f.close();
    }
  }
});

test("Web2 ingress startup journal failure stops only its actual child and preserves the original intent", async (t) => {
  const f = await ingressFixture();
  let child: ProcessIdentity | undefined;
  try {
    const lease = {
      ...f.lease,
      async record(phase: string, facts: unknown) {
        const recorded = await f.lease.record(phase, facts);
        if (phase === "public-ingress-process") {
          assert(facts && typeof facts === "object" && "identity" in facts);
          child = facts.identity as ProcessIdentity;
          // Real storage ran; inject the lost/failing journal acknowledgement.
          throw Error("injected_ingress_journal_failure");
        }
        return recorded;
      },
    };
    await assert.rejects(
      startPublicIngress(f.ingress, lease, () => lease.assertHeld()),
      /injected_ingress_journal_failure/,
    );
    assert(child);
    assert.equal(
      await processIdentity(child.hostPid),
      null,
      "failed startup must not strand a live child",
    );
    await f.lease.assertHeld();
    await assert.rejects(
      startPublicIngress(
        { ...f.ingress, executableSha256: "0".repeat(64) },
        f.lease,
        () => f.lease.assertHeld(),
      ),
      /ingress_binary_changed/,
    );
    const denied = join(f.root, "non-executable-caddy");
    await writeFile(denied, await readFile(f.ingress.executable), {
      flag: "wx",
      mode: 0o600,
    });
    await assert.rejects(
      startPublicIngress({ ...f.ingress, executable: denied }, f.lease, () =>
        f.lease.assertHeld(),
      ),
      /EACCES/,
    );
    t.diagnostic("Actual failed-start custody evidence: " + f.root);
  } finally {
    await f.close();
  }
});

test("an old ingress serving the right site cannot make a replacement on another port ready", { timeout: 25000 }, async (t) => {
  const f = await ingressFixture();
  t.after(() => f.close());
  const old = await startPublicIngress(f.ingress, f.lease, () => f.lease.assertHeld());
  t.after(async () => { await old.stop(); });
  await f.ready();

  const other = await ingressFixture();
  t.after(() => other.close());
  const executable = join(other.root, "wrong-port.mjs");
  const script = `#!${process.execPath}
import { createServer } from "node:net";
createServer().listen(0, "127.0.0.1");
`;
  await writeFile(executable, script, { mode: 0o700 });
  let child: ProcessIdentity | undefined;
  const lease = {
    ...other.lease,
    async record(phase: string, facts: unknown) {
      const result = await other.lease.record(phase, facts);
      if (phase === "public-ingress-process") {
        assert(facts && typeof facts === "object" && "identity" in facts);
        child = facts.identity as ProcessIdentity;
      }
      return result;
    },
  };
  await assert.rejects(async () => {
    const unexpected = await startPublicIngress(
      { ...f.ingress, executable, executableSha256: hash(Buffer.from(script)) },
      lease, () => lease.assertHeld(),
    );
    await unexpected.stop();
  }, /ingress_listener_not_owned/);
  assert(child);
  assert.equal(await processIdentity(child.hostPid), null);
  assert.equal((await f.call()).status, 200);
  assert.deepEqual(await processIdentity(old.identity.hostPid), old.identity);
});

test("two real ingress processes cannot share the same public listener", { timeout: 40000 }, async (t) => {
  const f = await ingressFixture();
  t.after(() => f.close());
  const old = await startPublicIngress(f.ingress, f.lease, () => f.lease.assertHeld());
  t.after(async () => { await old.stop(); });
  await f.ready();

  // A surviving Caddy may allow another Caddy to bind via SO_REUSEPORT.
  // A fresh supervisor must refuse to serve traffic alongside it.
  const fresh = await ingressFixture();
  t.after(() => fresh.close());
  await assert.rejects(async () => {
    const duplicate = await startPublicIngress(f.ingress, fresh.lease, () => fresh.lease.assertHeld());
    await duplicate.stop();
  }, new RegExp(`ingress_listener_not_owned_port_${f.ingress.httpsPort}|ingress_start_failed`));
  assert.equal((await f.call()).status, 200);
  assert.deepEqual(await processIdentity(old.identity.hostPid), old.identity);
});

test("Web2 ingress can clean its original child after the real operation lease is lost", async () => {
  const f = await ingressFixture();
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  try {
    edge = await startPublicIngress(f.ingress, f.lease, () =>
      f.lease.assertHeld(),
    );
    await f.ready();
    await rename(
      join(f.lease.directory, "active-operation.json"),
      join(f.lease.directory, "original-lease-before-loss.json"),
    );
    await assert.rejects(f.lease.assertHeld(), { code: "ENOENT" });
    assert.deepEqual(await edge.stop(), { code: 0, signal: null });
    assert.equal(await processIdentity(edge.identity.hostPid), null);
  } finally {
    try {
      await edge?.stop();
    } finally {
      await f.close();
    }
  }
});

test("Web2 ingress bounds cleanup when the actual owned child cannot handle SIGTERM", async () => {
  const f = await ingressFixture();
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  try {
    edge = await startPublicIngress(f.ingress, f.lease, () =>
      f.lease.assertHeld(),
    );
    await f.ready();
    assert.deepEqual(
      await processIdentity(edge.identity.hostPid),
      edge.identity,
    );
    process.kill(edge.identity.hostPid, "SIGSTOP");
    const started = performance.now(),
      terminal = await edge.stop();
    assert.deepEqual(terminal, { code: null, signal: "SIGKILL" });
    assert(performance.now() - started < 12000, "cleanup must remain bounded");
    assert.equal(await processIdentity(edge.identity.hostPid), null);
  } finally {
    try {
      await edge?.stop();
    } finally {
      await f.close();
    }
  }
});

test("registered ingress distinguishes healthy public_index_catching_up from failed startup and aligns outer and admission budgets", { timeout: 30000 }, async () => {
  // 1. Explicit outer-request and host-admission budget alignment checks.
  assert.equal(REGISTERED_INGRESS_WAIT_MS, 150_000);
  assert.equal(REGISTERED_INDEX_CATCHUP_WAIT_MS, 180_000);
  assert.equal(REGISTERED_INDEX_CATCHUP_PROBE_TIMEOUT_MS, 15_000);
  assert.ok(REGISTERED_INGRESS_WAIT_MS < REGISTERED_INDEX_CATCHUP_WAIT_MS);
  assert.ok(REGISTERED_INDEX_CATCHUP_WAIT_MS <= INSTALLATION_INGRESS_WAIT_MS);
  assert.ok(
    REGISTERED_INDEX_CATCHUP_WAIT_MS >= 120_000,
    "catch-up ceiling must comfortably cover observed ~75s MegaETH scan plus growth",
  );
  assert.ok(
    publishingActivationStartAdmissionBufferMs(false) <=
      web2RequestTimeoutMs("POST", "/api/web2/install"),
    "registered start admission buffer must fit inside POST /api/web2/install timeout",
  );
  assert.ok(
    publishingActivationAdmissionBufferMs(false) <=
      web2RequestTimeoutMs("POST", "/api/web2/publishing-reconcile"),
    "registered full restart admission buffer must fit inside POST /api/web2/publishing-reconcile timeout",
  );
  assert.ok(
    publishingActivationAdmissionBufferMs(false) <=
      web2RequestTimeoutMs("POST", "/api/web2/publishing-attach"),
    "registered full restart admission buffer must fit inside POST /api/web2/publishing-attach timeout",
  );

  const f = await ingressFixture();
  const communityId = "0x" + "55".repeat(32);
  const current = async () => { await f.lease.assertHeld(); };
  try {
    // 2. Healthy public_index_catching_up extends cleanly past startupWaitMs
    //    (including a slow chunk exceeding initial probeTimeoutMs) and becomes ready.
    let catchUpChunks = 0;
    f.setApplicationHandler((_req, res) => {
      catchUpChunks++;
      if (catchUpChunks <= 4) {
        const delayMs = catchUpChunks === 3 ? 450 : 120;
        setTimeout(() => {
          res.statusCode = 503;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "public_index_catching_up" }));
        }, delayMs);
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ communityId }));
    });
    let catchUpObs: CommunityIngressWaitObservation | undefined;
    await waitForCommunityIngress(f.ingress, communityId, current, undefined, {
      observe: (o) => { catchUpObs = o; },
      waitBudget: {
        startupWaitMs: 600,
        catchUpWaitMs: 3_000,
        probeTimeoutMs: 300,
        catchUpProbeTimeoutMs: 1_200,
      },
    });
    assert(catchUpObs);
    assert.equal(catchUpObs.outcome, "ready");
    assert.equal(catchUpObs.retryable.publicIndexCatchingUp, 4);
    assert.equal(catchUpObs.retryable.applicationBootPending, 0);
    assert.equal(catchUpObs.retryable.silentUpstream, 0);
    assert.ok(
      catchUpObs.elapsedMs > 600,
      `expected healthy catch-up to exceed startupWaitMs (600ms), got ${catchUpObs.elapsedMs}ms`,
    );

    // 3. Generic 503 failed startup NEVER unlocks the catch-up ceiling and fails closed at startupWaitMs.
    f.setApplicationHandler((_req, res) => {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "community_authority_unavailable" }));
    });
    let genericObs: CommunityIngressWaitObservation | undefined;
    await assert.rejects(
      waitForCommunityIngress(f.ingress, communityId, current, undefined, {
        observe: (o) => { genericObs = o; },
        waitBudget: { startupWaitMs: 600, catchUpWaitMs: 3_000, probeTimeoutMs: 300 },
      }),
    );
    assert(genericObs);
    assert.equal(genericObs.outcome, "deadline_exceeded");
    assert.equal(genericObs.retryable.publicIndexCatchingUp, 0);
    assert.ok(genericObs.retryable.applicationBootPending >= 1);
    assert.equal(genericObs.last?.class, "application_boot_pending");
    assert.ok(
      genericObs.elapsedMs < 1_500,
      `generic 503 startup failure must not inherit catchUpWaitMs, got ${genericObs.elapsedMs}ms`,
    );

    // 4. Regression mid-catch-up (starts catching up, then fails with generic 503)
    //    fails closed within startupWaitMs of the regression instead of lingering until catchUpWaitMs.
    let regCalls = 0;
    f.setApplicationHandler((_req, res) => {
      regCalls++;
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: regCalls === 1 ? "public_index_catching_up" : "application_crashed",
        }),
      );
    });
    let regObs: CommunityIngressWaitObservation | undefined;
    await assert.rejects(
      waitForCommunityIngress(f.ingress, communityId, current, undefined, {
        observe: (o) => { regObs = o; },
        waitBudget: { startupWaitMs: 600, catchUpWaitMs: 4_000, probeTimeoutMs: 300 },
      }),
    );
    assert(regObs);
    assert.equal(regObs.outcome, "deadline_exceeded");
    assert.equal(regObs.retryable.publicIndexCatchingUp, 1);
    assert.ok(regObs.retryable.applicationBootPending >= 1);
    assert.equal(regObs.last?.class, "application_boot_pending");
    assert.ok(
      regObs.elapsedMs < 1_800,
      `mid-catch-up crash must fail promptly after startupWaitMs, got ${regObs.elapsedMs}ms`,
    );

    // 5. Stalled catch-up (public_index_catching_up forever) fails closed at bounded catchUpWaitMs.
    f.setApplicationHandler((_req, res) => {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "public_index_catching_up" }));
    });
    let stallObs: CommunityIngressWaitObservation | undefined;
    await assert.rejects(
      waitForCommunityIngress(f.ingress, communityId, current, undefined, {
        observe: (o) => { stallObs = o; },
        waitBudget: { startupWaitMs: 400, catchUpWaitMs: 1_200, probeTimeoutMs: 300 },
      }),
    );
    assert(stallObs);
    assert.equal(stallObs.outcome, "deadline_exceeded");
    assert.ok(stallObs.retryable.publicIndexCatchingUp >= 2);
    assert.equal(stallObs.last?.class, "public_index_catching_up");
    assert.ok(
      stallObs.elapsedMs >= 1_100 && stallObs.elapsedMs < 2_200,
      `stalled catch-up must stop at catchUpWaitMs (1200ms), got ${stallObs.elapsedMs}ms`,
    );
  } finally {
    await f.close();
  }
});

test("waitForCommunityIngress reuses keep-alive TLS sockets without leaking secureConnect listeners", { timeout: 20000 }, async () => {
  const f = await ingressFixture();
  const communityId = "0x" + "66".repeat(32);
  const current = async () => { await f.lease.assertHeld(); };
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => {
    if (warning.name === "MaxListenersExceededWarning") warnings.push(warning);
  };
  process.on("warning", onWarning);
  try {
    let calls = 0;
    f.setApplicationHandler((_req, res) => {
      calls++;
      res.setHeader("connection", "keep-alive");
      res.setHeader("content-type", "application/json");
      if (calls <= 15) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "public_index_catching_up" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ communityId }));
    });
    let obs: CommunityIngressWaitObservation | undefined;
    await waitForCommunityIngress(f.ingress, communityId, current, undefined, {
      observe: (o) => { obs = o; },
      waitBudget: {
        startupWaitMs: 10_000,
        catchUpWaitMs: 15_000,
        probeTimeoutMs: 2_000,
        catchUpProbeTimeoutMs: 2_000,
      },
    });
    assert(obs);
    assert.equal(obs.outcome, "ready");
    assert.equal(obs.retryable.publicIndexCatchingUp, 15);
    assert.equal(obs.last?.tlsEstablished, true);
    assert.equal(
      warnings.length,
      0,
      `expected zero MaxListenersExceededWarning events across 15 keep-alive retries, got: ${warnings.map((w) => w.message).join("; ")}`,
    );
  } finally {
    process.off("warning", onWarning);
    await f.close();
  }
});

test("registered start succeeds when upstream answers verified TLS after ~80 s of connection resets (scaled via waitBudget)", { timeout: 20000 }, async () => {
  const f = await ingressFixture();
  const communityId = "0x" + "77".repeat(32);
  const current = async () => { await f.lease.assertHeld(); };
  const scale = 50; // 150 s -> 3000 ms, 80 s -> 1600 ms, prior 60 s -> 1200 ms
  const scaledStartupWaitMs = Math.round(REGISTERED_INGRESS_WAIT_MS / scale);
  const scaledCatchUpWaitMs = Math.round(REGISTERED_INDEX_CATCHUP_WAIT_MS / scale);
  const scaledOldLimitMs = Math.round(60_000 / scale);
  const scaledBootResetMs = Math.round(80_000 / scale);
  const upstreamPort = Number(new URL(f.ingress.upstream).port);
  f.setCommunityResponse(200, communityId);

  const openSockets = new Set<Socket>();
  let readyAt: number | undefined;
  const proxy = tcpServer((client) => {
    openSockets.add(client);
    client.once("close", () => { openSockets.delete(client); });
    const now = Date.now();
    if (readyAt === undefined) readyAt = now + scaledBootResetMs;
    if (now < readyAt) {
      client.on("error", () => {});
      // Wait for the TLS ClientHello so resetAndDestroy reliably surfaces ECONNRESET.
      client.once("data", () => { client.resetAndDestroy(); });
      return;
    }
    const target = tcpConnect({ host: "127.0.0.1", port: upstreamPort });
    openSockets.add(target);
    target.once("close", () => { openSockets.delete(target); });
    client.pipe(target);
    target.pipe(client);
    client.on("error", () => { target.destroy(); });
    target.on("error", () => { client.destroy(); });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const address = proxy.address();
    assert(address && typeof address !== "string");
    const proxiedIngress = {
      ...f.ingress,
      upstream: `https://127.0.0.1:${address.port}`,
    };
    let obs: CommunityIngressWaitObservation | undefined;
    await waitForCommunityIngress(proxiedIngress, communityId, current, undefined, {
      observe: (o) => { obs = o; },
      waitBudget: {
        startupWaitMs: scaledStartupWaitMs,
        catchUpWaitMs: scaledCatchUpWaitMs,
        probeTimeoutMs: 500,
      },
    });
    assert(obs);
    assert.equal(obs.outcome, "ready");
    assert.ok(
      obs.retryable.connectionReset >= 3,
      `expected multiple ECONNRESET retries during ~80s scaled boot, got ${obs.retryable.connectionReset}`,
    );
    assert.equal(obs.retryable.publicIndexCatchingUp, 0);
    assert.equal(obs.last?.class, "ready");
    assert.equal(obs.last?.tlsEstablished, true);
    assert.equal(obs.last?.httpStatus, 200);
    assert.ok(
      obs.elapsedMs >= scaledBootResetMs,
      `expected upstream readiness after scaled ~80s reset window (${scaledBootResetMs}ms), got ${obs.elapsedMs}ms`,
    );
    assert.ok(
      obs.elapsedMs > scaledOldLimitMs,
      `expected wait to exceed scaled prior 60s limit (${scaledOldLimitMs}ms), got ${obs.elapsedMs}ms`,
    );
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await f.close();
  }
});
