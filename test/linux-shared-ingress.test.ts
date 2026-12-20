import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmod, link, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { once } from "node:events";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { hash, processIdentity } from "../deploy/linux/backend-state.ts";
import {
  publicIngressFrom, retainPublicIngress, startPublicIngress,
} from "../deploy/linux/public-ingress.ts";
import { ingressFixture } from "./fixtures/linux-web2-installation.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";

function plainRequest(port: number, host: string) {
  return new Promise<{ status?: number; location?: string }>((resolve, reject) => {
    get({ hostname: "127.0.0.1", port, path: "/probe-path?probe=1",
      headers: { Host: host }, agent: false, signal: AbortSignal.timeout(3000) }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location });
    }).once("error", reject);
  });
}

// Exercise the actual adapted port-80 routes, including explicit default
// ports, without binding a public socket or loading the public TLS app.
async function exerciseHttpRoutes(f: Awaited<ReturnType<typeof ingressFixture>>, routes: unknown) {
  const port = f.ingress.httpPort;
  const path = join(f.root, "http-routes.json");
  await writeFile(path, JSON.stringify({
    admin: { disabled: true },
    apps: { http: { http_port: port, servers: { plain: {
      listen: ["127.0.0.1:" + port], automatic_https: { disable: true }, routes,
    } } } },
  }), { mode: 0o600 });
  const child = spawn(f.ingress.executable, ["run", "--config", path], {
    cwd: f.root, env: { HOME: f.root, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "inherit"],
  });
  await once(child, "spawn");
  const terminal = once(child, "exit");
  try {
    const deadline = AbortSignal.timeout(5000);
    for (;;) {
      try {
        assert.deepEqual(await plainRequest(port, "Community.Example:80"), {
          status: 308, location: "https://community.example/probe-path?probe=1",
        });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || child.exitCode !== null) throw error;
        await delay(50, undefined, { signal: deadline });
      }
    }
    assert.deepEqual(await plainRequest(port, "COMMUNITY.EXAMPLE"), {
      status: 308, location: "https://community.example/probe-path?probe=1",
    });
    for (const host of ["CLUB.HNS-TEST:80", "community.example:443", "communityXexample:80",
      "community.example.invalid:80", "127.0.0.1:80"]) {
      assert.deepEqual(await plainRequest(port, host), { status: 421, location: undefined });
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const fallback = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 7000);
    try { await terminal; } finally { clearTimeout(fallback); }
  }
}

test("one Caddy serves verified Web2 and only the pinned TLS 1.3 redirect across restart", { timeout: 35000 }, async (t) => {
  const f = await ingressFixture();
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  try {
    const hnsRedirect = await sharedLeaf(f.root);
    const ingress = { ...f.ingress, hnsRedirect };
    const web = new URL(ingress.origin), name = hnsRedirect.hnsHostname;
    const host = name + ":" + ingress.httpsPort;
    const ca = await readFile(hnsRedirect.tlsCertFile);
    const expected = new X509Certificate(ca);
    const retained = await retainPublicIngress(ingress, f.lease);
    const starts = [];
    for (let pass = 0; pass < 2; pass++) {
      edge = await startPublicIngress(ingress, f.lease, () => f.lease.assertHeld());
      await f.ready();
      assert.equal(hash(await readFile(ingress.configurationFile)), retained.sha256);
      const webResponse = await f.call("/api/public/community", {
        maxVersion: "TLSv1.2",
        headers: { Host: web.host, "X-Pirate-Readback-Key": "forged", Forwarded: "host=forged" },
      });
      assert.equal(webResponse.status, 200);
      const upstream = JSON.parse(webResponse.body);
      assert.equal(upstream.headers.host, web.host);
      assert.equal(upstream.headers.forwarded, undefined);
      assert.equal(upstream.headers["x-pirate-readback-key"], undefined);
      const mixed = await f.call("/", { headers: { Host: web.host.toUpperCase() } });
      assert.equal(mixed.status, 200);
      assert.equal(JSON.parse(mixed.body).headers.host, web.host);
      const before = f.requests();
      assert.equal((await f.call("/_operator/readback")).status, 404);
      let fingerprint: string | undefined;
      const response = await f.call("/_operator/probe-path?next=probe-query", {
        servername: name, ca, minVersion: "TLSv1.3",
        checkServerIdentity(_host, peer) {
          fingerprint = peer.fingerprint256;
          return expected.raw.equals(peer.raw) ? undefined : Error("unexpected_redirect_leaf");
        },
        headers: {
          Host: host, Cookie: "id=probe-cookie", Authorization: "Bearer probe-auth",
          "X-Forwarded-Host": "probe-host.test", "X-Pirate-Readback-Key": "probe-key",
        },
      });
      assert.equal(fingerprint, expected.fingerprint256);
      assert.equal(response.status, 302);
      assert.equal(response.headers.location, ingress.origin + "/");
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["set-cookie"], undefined);
      assert.doesNotMatch(JSON.stringify(response), /probe-|_operator/);
      const mixedRedirect = await f.call("/", {
        servername: name, ca, headers: { Host: host.toUpperCase() },
      });
      assert.equal(mixedRedirect.status, 302);
      assert.equal(mixedRedirect.headers.location, ingress.origin + "/");

      for (const [servername, authority] of [
        [name, web.host], [web.hostname, host], [name, "127.0.0.1"], [web.hostname, "127.0.0.1"],
        [name, "unknown.test"], [name, name + ":1"], [web.hostname, web.hostname + ":1"],
        [name, web.host.toUpperCase()], [web.hostname, host.toUpperCase()],
      ]) {
        const refused = await f.call("/", {
          servername, ...(servername === name ? { ca } : {}), headers: { Host: authority },
        });
        assert.equal(refused.status, 421);
        assert.equal(refused.headers.location, undefined);
      }
      for (const [servername, authority] of [
        ["", host], ["unknown.test", web.host], ["", "127.0.0.1"], ["127.0.0.1", web.host],
      ]) {
        // Observe a server refusal even if a default certificate would be untrusted.
        await assert.rejects(f.call("/", {
          servername, rejectUnauthorized: false, headers: { Host: authority },
        }), /alert|ECONNRESET|socket hang up/i);
      }
      await assert.rejects(f.call("/", {
        servername: name, ca, maxVersion: "TLSv1.2", headers: { Host: host },
      }), /alert|protocol version|ECONNRESET/i);
      for (const authority of [web.hostname, web.hostname.toUpperCase() + ":" + ingress.httpPort]) {
        assert.deepEqual(await plainRequest(ingress.httpPort, authority), {
          status: 308, location: ingress.origin + "/probe-path?probe=1",
        });
      }
      for (const authority of [name, name.toUpperCase() + ":" + ingress.httpPort,
        "unknown.test", "127.0.0.1", web.host]) {
        assert.deepEqual(await plainRequest(ingress.httpPort, authority), { status: 421, location: undefined });
      }
      assert.equal(f.requests(), before);
      f.replaceUpstreamTrust(false);
      assert.equal((await f.call()).status, 502);
      f.replaceUpstreamTrust(true);
      await f.ready();
      starts.push({ identity: edge.identity, fingerprint, location: response.headers.location,
        webRootSha256: hash(await readFile(f.rootCertificate)) });
      assert.deepEqual(await edge.stop(), { code: 0, signal: null });
      assert.equal(await processIdentity(edge.identity.hostPid), null);
      edge = undefined;
    }
    assert.equal(starts[0].webRootSha256, starts[1].webRootSha256);
    const proof = join(f.root, "shared-ingress.json");
    await writeFile(proof, JSON.stringify({
      schema: "pirate.shared-ingress-test/1", starts, port: ingress.httpsPort, httpPort: ingress.httpPort,
      executableSha256: ingress.executableSha256, configurationSha256: retained.sha256,
      isolation: true, untrustedUpstreamRefused: true, publicAcmeExercised: false,
    }) + "\n", { mode: 0o600 });
    t.diagnostic(proof);
  } finally {
    try { await edge?.stop(); } finally { await f.close(); }
  }
});

test("shared startup cancels the probe when Caddy exits on occupied ports", async () => {
  const f = await ingressFixture();
  const occupied = createServer(socket => socket.destroy());
  // Hold the TLS connection open without answering. A probe left running
  // after child exit would fail on its own socket timeout.
  const stalled = createServer(socket => {
    socket.on("error", error => assert.equal((error as NodeJS.ErrnoException).code, "ECONNRESET"));
    socket.resume();
  });
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  try {
    const hnsRedirect = await sharedLeaf(f.root);
    occupied.listen(f.ingress.httpPort, "127.0.0.1");
    await once(occupied, "listening");
    stalled.listen(f.ingress.httpsPort, "127.0.0.1");
    await once(stalled, "listening");
    let pid: number | undefined;
    await assert.rejects(async () => {
      edge = await startPublicIngress({ ...f.ingress, hnsRedirect }, {
        ...f.lease,
        async record(phase, facts) {
          if (phase === "public-ingress-process")
            pid = (facts as { identity: { hostPid: number } }).identity.hostPid;
          return f.lease.record(phase, facts);
        },
      }, () => f.lease.assertHeld());
    }, /ingress_start_failed/);
    assert(pid);
    assert.equal(await processIdentity(pid), null);
    assert(occupied.listening && stalled.listening);
  } finally {
    occupied.close();
    stalled.close();
    try { await edge?.stop(); } finally { await f.close(); }
  }
});

test("shared ingress refuses unsafe addresses, file substitution and stale proof before spawn", async (t) => {
  const f = await ingressFixture();
  try {
    const h = await sharedLeaf(f.root), other = await sharedLeaf(f.root);
    const input = { ...f.ingress, hnsRedirect: h };
    const acme = { ...input, httpsPort: 443, httpPort: 80, origin: "https://community.example",
      tls: { kind: "public-acme", directory: "https://acme.example/directory" } };
    // Adapt the public candidate without opening ports or contacting an issuer.
    const candidate = await retainPublicIngress({
      ...acme, configurationFile: join(f.root, "config", "public.caddy"),
    }, f.lease);
    const { stdout } = await promisify(execFile)(acme.executable,
      ["adapt", "--config", candidate.configurationFile, "--adapter", "caddyfile"],
      { timeout: 10000, env: { HOME: f.root, PATH: "/usr/bin:/bin" } });
    const config = JSON.parse(stdout);
    assert.equal(config.admin.disabled, true);
    const servers = Object.values<{ listen: string[]; routes: unknown[] }>(config.apps.http.servers);
    const listeners = servers.flatMap((server) => server.listen);
    assert.deepEqual(listeners.filter((addr) => addr.endsWith(":443")), [":443"]);
    assert.deepEqual(listeners.filter((addr) => addr.endsWith(":80")), [":80"]);
    await exerciseHttpRoutes(f, servers.find(server => server.listen.includes(":80"))!.routes);
    const tls = config.apps.tls;
    assert.equal(tls.certificates.load_files.length, 1);
    assert(!tls.certificates.automate?.includes(h.hnsHostname));
    assert(tls.automation.policies.some((p: { subjects?: string[]; issuers?: { ca?: string }[] }) =>
      p.subjects?.length === 1 && p.subjects[0] === "community.example" &&
      p.issuers?.some((issuer) => issuer.ca === acme.tls.directory)));
    await writeFile(join(f.root, "adapted-public.json"), stdout, { mode: 0o600 });
    for (const patch of [
      { origin: "https://192.0.2.1" }, { origin: "https://[2001:db8::1]" },
      { origin: "https://*.example" }, { origin: "https://community.example." },
      { origin: "https://" + h.hnsHostname }, { httpsPort: 8443 }, { httpPort: 8080 },
      { tls: { ...acme.tls, email: "{$HOME}@example.org" } },
      { tls: { ...acme.tls, directory: "https://example.org/{env.HOME}" } },
      { dataDirectory: "/tmp/{$HOME}" }, { upstreamCaFile: "/tmp/{env.HOME}" },
      { dataDirectory: join(dirname(h.tlsKeyFile), "data") },
      ...[null, { ...h, canonicalOrigin: "https://other.example" }, { ...h, tlsKeyFile: h.tlsCertFile },
        { ...h, hnsHostname: "127.0.0.1" }, { ...h, hnsHostname: "club.0xff" },
        { ...h, hnsHostname: "club.hns\n}" }, { ...h, tlsCertFile: "/tmp/../cert" },
        { ...h, tlsKeyFile: "/tmp/{$HOME}" }, { ...h, allowedSpkiSha256: [] },
        { ...h, allowedSpkiSha256: [...h.allowedSpkiSha256, ...h.allowedSpkiSha256] },
      ].map((hnsRedirect) => ({ hnsRedirect })),
    ]) assert.throws(() => publicIngressFrom({ ...acme, ...patch }));
    // Never attempt a public launch in CI, including on permissive hosts.
    const floor = Number(await readFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8"));
    if (floor > 80 || process.geteuid!() === 0) {
      await assert.rejects(startPublicIngress(acme, f.lease, async () => {
        throw Error("unexpected_public_start_admission");
      }), floor > 80 ? /shared_ingress_unprivileged_port_start/ : /shared_ingress_nonroot_required/);
    }
    const alias = join(f.root, "alias");
    await symlink(h.tlsKeyFile, alias);
    const initial = await readdir(f.lease.directory);
    const refuse = (hnsRedirect: typeof h) => assert.rejects(
      startPublicIngress({ ...input, hnsRedirect }, f.lease, () => f.lease.assertHeld()),
    );
    await refuse({ ...h, tlsCertSha256: other.tlsCertSha256 });
    await refuse({ ...h, allowedSpkiSha256: other.allowedSpkiSha256 });
    await refuse({ ...h, tlsKeyFile: other.tlsKeyFile });
    await refuse({ ...h, tlsKeyFile: alias });
    await refuse(await sharedLeaf(f.root, "DNS:community.test"));
    await refuse(await sharedLeaf(f.root, "DNS:club.hns-test,DNS:community.test"));
    await refuse(await sharedLeaf(f.root, "DNS:club.hns-test,IP:127.0.0.1"));
    await chmod(h.tlsKeyFile, 0o644);
    await refuse(h);
    await chmod(h.tlsKeyFile, 0o600);
    await link(other.tlsCertFile, join(f.root, "linked"));
    await refuse(other);
    assert.deepEqual(await readdir(f.lease.directory), initial);
    await assert.rejects(readFile(input.configurationFile), { code: "ENOENT" });

    const retained = await retainPublicIngress(input, f.lease);
    const replacement = await sharedLeaf(f.root);
    await assert.rejects(retainPublicIngress({ ...input, hnsRedirect: replacement }, f.lease),
      /original_ingress_configuration_changed/);
    let intent = false;
    await assert.rejects(startPublicIngress(input, {
      ...f.lease,
      async record(phase, facts) {
        const ref = await f.lease.record(phase, facts);
        if (phase === "public-ingress-start-intent") {
          intent = true;
          await writeFile(h.tlsCertFile, await readFile(replacement.tlsCertFile));
        }
        return ref;
      },
    }, () => f.lease.assertHeld()), /hns_tls_cert_changed/);
    assert(intent);
    assert.equal((await readdir(f.lease.directory)).length, initial.length + 1);
    assert.equal(hash(await readFile(input.configurationFile)), retained.sha256);
    t.diagnostic(join(f.root, "adapted-public.json"));
  } finally {
    await f.close();
  }
});
