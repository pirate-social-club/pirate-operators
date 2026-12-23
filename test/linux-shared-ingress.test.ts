import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmod, chown, link, lstat, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { once } from "node:events";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { hash, processIdentity } from "../deploy/linux/backend-state.ts";
import {
  publicIngressFrom, retainPublicIngress, startPublicIngress,
} from "../deploy/linux/public-ingress.ts";
import { requireSharedPortAccess, verifySharedInputs, withoutCapabilities } from "../deploy/linux/shared-ingress.ts";
import { ingressFixture } from "./fixtures/linux-web2-installation.ts";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";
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

test("shared startup cancels the probe when Caddy exits on occupied ports", async (t) => {
  const f = await ingressFixture(), logged = captureNotices(t), starts: string[] = [];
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
          starts.push(phase);
          if (phase === "public-ingress-process")
            pid = (facts as { identity: { hostPid: number } }).identity.hostPid;
          return f.lease.record(phase, facts);
        },
      }, () => f.lease.assertHeld());
    // Web2 alone is tried once more, and the occupied ports refuse it too.
    }, /ingress_start_failed|ingress_listener_not_owned/);
    assert(pid);
    assert.equal(await processIdentity(pid), null);
    // The name is not blamed for a port that another program holds.
    assert.deepEqual(logged.map(row => row.event), ["ingress_port_in_use"]);
    assert.equal(starts.filter(phase => phase === "public-ingress-start-intent").length, 2);
    assert(occupied.listening && stalled.listening);
  } finally {
    occupied.close();
    stalled.close();
    try { await edge?.stop(); } finally { await f.close(); }
  }
});

/** The ingress notices of this process, one parsed row for each. */
function captureNotices(t: TestContext) {
  const rows: Record<string, string>[] = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", ((chunk: string | Uint8Array) => {
    if (/"event":"(hns_redirect|ingress)_/.test(String(chunk))) rows.push(JSON.parse(String(chunk)));
    return write(chunk);
  }) as typeof process.stderr.write);
  return rows;
}

// Ways a start with two names can hurt the site although the leaf is sound:
// 1. Caddy exits early with the redirect, and the whole service stops.
// 2. The failed child stays, or Web2 is tried more than once more.
// 3. A slow host loses the redirect although Caddy was only starting.
// 4. A refused authority check starts a second child, or leaves the first.
// 5. A check that refuses before Caddy starts does not prevent it, or what the
//    refused start recorded hinders the next start.
test("an early Caddy exit costs only the redirect, and a slow Caddy costs nothing", { timeout: 60000 }, async (t) => {
  const f = await ingressFixture(), logged = captureNotices(t);
  const hnsRedirect = await sharedLeaf(f.root);
  const pids: number[] = [], phases: string[] = [];
  let served: boolean | undefined;
  /** Every process that a start made, with the redirect or without it. */
  const launched = async (label: string) =>
    (await readFile(join(f.root, label + ".launched"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  /** Caddy behind a script that acts only on the shared configuration. */
  const start = async (label: string, shared: string, assertCurrent = () => f.lease.assertHeld()) => {
    const executable = join(f.root, label);
    await writeFile(executable, `#!/bin/sh\necho start >> ${executable}.launched\ncase "$3" in /proc/self/fd/6) ${shared};; esac\nexec ${f.ingress.executable} "$@"\n`, { mode: 0o700 });
    pids.length = logged.length = phases.length = 0;
    const edge = await startPublicIngress({ ...f.ingress, hnsRedirect, executable, executableSha256: hash(await readFile(executable)),
      configurationFile: join(f.root, "config", label) }, {
      ...f.lease,
      async record(phase, facts) {
        phases.push(phase);
        if (phase === "public-ingress-process") pids.push((facts as { identity: { hostPid: number } }).identity.hostPid);
        return f.lease.record(phase, facts);
      },
    }, assertCurrent);
    try {
      await f.ready();
      served = edge.servesRedirect();
      return await f.call("/", { servername: hnsRedirect.hnsHostname, ca: await readFile(hnsRedirect.tlsCertFile),
        headers: { Host: hnsRedirect.hnsHostname + ":" + f.ingress.httpsPort } }).then(reply => reply.status, () => null);
    } finally {
      await edge.stop();
      assert.equal(edge.servesRedirect(), false, "a stopped ingress serves nothing");
    }
  };
  try {
    assert.equal(await start("early-exit", "sleep 0.3; exit 1"), null);
    assert.equal(served, false);
    assert.deepEqual(logged, [{ level: "error", event: "hns_redirect_disabled", hnsHostname: "club.hns-test",
      reason: "ingress_start_failed", action: "continue_without_redirect" }]);
    assert.equal(pids.length, 2);
    assert.equal(await processIdentity(pids[0]!), null);

    assert.equal(await start("slow", "sleep 6"), 302);
    assert.equal(served, true);
    assert.deepEqual([logged, pids.length], [[], 1]);

    // Refused once Caddy is up: the check that finds a child also finds it serving.
    let up: number | undefined;
    await assert.rejects(start("refused-after", ":", async () => {
      if (!pids.length) return;
      up = (await f.call()).status;
      throw Error("authority_refused");
    }), /authority_refused/);
    assert.equal(up, 200, "the refusal came while Caddy served");
    assert.deepEqual([logged, pids.length, await launched("refused-after")], [[], 1, 1]);
    assert.equal(await processIdentity(pids[0]!), null);

    // Refused before Caddy starts: only the intent is recorded.
    await assert.rejects(start("refused-before", ":", async () => { throw Error("authority_refused"); }), /authority_refused/);
    assert.deepEqual([logged, phases], [[], ["public-ingress-start-intent"]]);
    // The next start with the same files and history is an ordinary one, and
    // the only one that ever made a process.
    assert.equal(await start("refused-before", ":"), 302);
    assert.equal(served, true);
    assert.deepEqual([logged, phases], [[], ["public-ingress-start-intent", "public-ingress-process"]]);
    assert.equal(await launched("refused-before"), 1);
  } finally {
    await f.close();
  }
});

test("the shared Caddy command cannot gain a privilege again after the exec", async () => {
  const [command, ...args] = withoutCapabilities("/usr/bin/cat", ["/proc/self/status"]);
  // A sandbox can set the flag for every process, so also check the command.
  assert.deepEqual([command, args[0]], ["/usr/bin/setpriv", "--no-new-privs"]);
  const { stdout } = await promisify(execFile)(command, args);
  assert.match(stdout, /^NoNewPrivs:\s*1$/m);
});

// The unit keeps CAP_NET_BIND_SERVICE for a boot whose port floor is high again.
test("on ports 80 and 443 a low floor serves both names without capabilities, and a raised floor serves Web2 alone", { timeout: 60000 }, async (t) => {
  const run = await lowPortNamespace(t, 30000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  const boot = (floor: number) => run(floor, join(import.meta.dirname, "fixtures/shared-ingress-low-ports.ts"));
  const none = "0".repeat(16), bind = "0000000000000400";
  const all = (value: string) => ({ CapInh: value, CapPrm: value, CapEff: value, CapAmb: value });
  const both = { floor: 80, offered: "DNS:club.18p", service: all(bind), caddy: all(none), disabled: [] };
  assert.deepEqual(await boot(80), both);
  assert.deepEqual(await boot(1024), { floor: 1024, offered: null, service: all(bind), caddy: all(bind),
    disabled: [{ hnsHostname: "club.18p", reason: "shared_ingress_unprivileged_port_start" }] });
  assert.deepEqual(await boot(80), both);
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
      // A high floor leaves only Web2 to start, which asks for admission first.
      const root = process.geteuid!() === 0;
      if (!root) await assert.rejects(requireSharedPortAccess(), /shared_ingress_unprivileged_port_start/);
      await assert.rejects(startPublicIngress(acme, f.lease, async () => {
        throw Error("public_start_not_admitted");
      }), root ? /shared_ingress_nonroot_required/ : /public_start_not_admitted/);
    }
    const alias = join(f.root, "alias");
    await symlink(h.tlsKeyFile, alias);
    const initial = await readdir(f.lease.directory);
    const refuse = (hnsRedirect: typeof h) => assert.rejects(
      async () => verifySharedInputs(publicIngressFrom({ ...input, hnsRedirect })),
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
    const late = await startPublicIngress(input, {
      ...f.lease,
      async record(phase, facts) {
        const ref = await f.lease.record(phase, facts);
        if (phase === "public-ingress-start-intent" && !intent) {
          intent = true;
          await writeFile(h.tlsCertFile, await readFile(replacement.tlsCertFile));
        }
        return ref;
      },
    }, () => f.lease.assertHeld());
    // A leaf that changes during startup is never served. Web2 still starts.
    try {
      await f.ready();
      await assert.rejects(f.call("/", { servername: h.hnsHostname, rejectUnauthorized: false }), /alert|ECONNRESET/i);
    } finally {
      await late.stop();
    }
    assert(intent);
    assert.equal(hash(await readFile(input.configurationFile)), retained.sha256);
    t.diagnostic(join(f.root, "adapted-public.json"));
  } finally {
    await f.close();
  }
});

test("a faulty redirect leaf never stops Web2 at a restart, and a repaired one serves again", { timeout: 60000 }, async (t) => {
  const f = await ingressFixture();
  const name = "club.18p", logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", ((chunk: string | Uint8Array) => {
    logged.push(String(chunk));
    return write(chunk);
  }) as typeof process.stderr.write);
  const start = (hnsRedirect: Awaited<ReturnType<typeof sharedLeaf>>, configuration = "Caddyfile") =>
    startPublicIngress({ ...f.ingress, configurationFile: join(f.root, "config", configuration), hnsRedirect },
      f.lease, () => f.lease.assertHeld());
  const visit = async (ca: Buffer) => (await f.call("/", { servername: name, ca,
    headers: { Host: name + ":" + f.ingress.httpsPort } }));
  const degraded = async (fault: string, reason: RegExp, h: Awaited<ReturnType<typeof sharedLeaf>>, configuration?: string) => {
    logged.length = 0;
    const edge = await start(h, configuration);
    try {
      await f.ready();
      assert.equal((await f.call("/_operator/readback")).status, 404, fault);
      // No certificate at all is offered for the name, not even an untrusted one.
      await assert.rejects(f.call("/", { servername: name, rejectUnauthorized: false,
        headers: { Host: name + ":" + f.ingress.httpsPort } }), /alert|ECONNRESET/i, fault);
    } finally {
      await edge.stop();
    }
    const rows = logged.filter(line => line.includes("hns_redirect_disabled")).map(line => JSON.parse(line));
    assert.equal(rows.length, 1, fault);
    assert.deepEqual({ ...rows[0], reason: "" }, { level: "error", event: "hns_redirect_disabled", hnsHostname: name,
      reason: "", action: "continue_without_redirect" });
    assert.match(rows[0].reason, reason, fault);
    assert(!JSON.stringify(rows).includes(f.root), "a log line names no path");
  };
  const healthy = async (h: Awaited<ReturnType<typeof sharedLeaf>>, ca: Buffer) => {
    logged.length = 0;
    const edge = await start(h);
    try {
      await f.ready();
      const response = await visit(ca);
      assert.deepEqual([response.status, response.headers.location], [302, f.ingress.origin + "/"]);
      assert(!logged.join("").includes("hns_redirect_disabled"));
    } finally {
      await edge.stop();
    }
  };
  try {
    const h = await sharedLeaf(f.root, "DNS:" + name, name), other = await sharedLeaf(f.root, "DNS:" + name, name);
    const cert = await readFile(h.tlsCertFile), key = await readFile(h.tlsKeyFile), dir = dirname(h.tlsKeyFile);
    await healthy(h, cert);
    const original = await readFile(join(f.root, "config", "Caddyfile"));
    const swap = async (path: string, away: () => Promise<unknown>, fault: string, reason: RegExp) => {
      await rename(path, path + ".kept");
      await away();
      await degraded(fault, reason, h);
      await rename(path + ".kept", path);
    };
    const nothing = async () => undefined;
    await swap(h.tlsCertFile, nothing, "missing certificate", /^ENOENT$/);
    await swap(h.tlsKeyFile, nothing, "missing key", /^ENOENT$/);
    await swap(dir, nothing, "missing directory", /^ENOENT$/);
    await swap(h.tlsCertFile, () => writeFile(h.tlsCertFile, "damaged", { mode: 0o600 }), "corrupt certificate", /^hns_tls_cert_changed$/);
    await swap(h.tlsKeyFile, () => writeFile(h.tlsKeyFile, "damaged", { mode: 0o600 }), "corrupt key", /^shared_ingress_single_key_required$/);
    await swap(h.tlsKeyFile, async () => writeFile(h.tlsKeyFile, await readFile(other.tlsKeyFile), { mode: 0o600 }),
      "another key", /^shared_ingress_key_mismatch$/);
    for (const [path, mode, fault, reason] of [
      [h.tlsKeyFile, 0o644, "exposed key", /^backend_private_file_required$/],
      [dir, 0o755, "exposed directory", /^backend_private_directory_required$/],
    ] as const) {
      await chmod(path, mode);
      await degraded(fault, reason, h);
      await chmod(path, path === dir ? 0o700 : 0o600);
    }
    // Root can read a mode-000 file. Give each file a foreign owner there.
    for (const [path, label, wrongOwner] of [
      [h.tlsKeyFile, "key", /^backend_private_file_required$/],
      [h.tlsCertFile, "certificate", /^hns_tls_cert_file_invalid$/],
    ] as const) {
      if (process.getuid!() === 0) {
        const { uid, gid } = await lstat(path);
        await chown(path, 65534, gid);
        try { await degraded("foreign " + label, wrongOwner, h); }
        finally { await chown(path, uid, gid); }
      } else {
        await chmod(path, 0o000);
        try { await degraded("unreadable " + label, /^EACCES$/, h); }
        finally { await chmod(path, 0o600); }
      }
    }
    // These differ in the signed selection, so each has its own configuration.
    await degraded("pin mismatch", /^hns_tls_spki_pin_mismatch$/, { ...h, allowedSpkiSha256: other.allowedSpkiSha256 }, "pin");
    const garbage = join(dirname(other.tlsCertFile), "garbage.pem");
    await writeFile(garbage, "damaged", { mode: 0o600 });
    await degraded("pinned garbage", /^[A-Za-z0-9_]+$/, { ...h, tlsCertFile: garbage, tlsCertSha256: hash("damaged") }, "garbage");
    // Node accepts this small key. Caddy cannot serve it, so only the live probe finds out.
    const weak = await sharedLeaf(f.root, "DNS:" + name, name, ["-newkey", "rsa:512"]);
    await degraded("leaf that Caddy refuses", /^[A-Za-z0-9_]+$/, weak, "weak");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 86_400_000 });
    await degraded("expired", /^leaf_cert_not_valid_at_time$/, h);
    t.mock.timers.reset();

    // Nothing above changed the signed configuration or the leaf.
    assert.deepEqual(await readFile(join(f.root, "config", "Caddyfile")), original);
    assert.deepEqual([await readFile(h.tlsCertFile), await readFile(h.tlsKeyFile)], [cert, key]);
    await healthy(h, cert);

    // Faults that are not the leaf's still refuse to start.
    await writeFile(join(f.root, "config", "Caddyfile"), "changed", { mode: 0o600 });
    await chmod(h.tlsKeyFile, 0o644);
    await assert.rejects(start(h), /original_ingress_configuration_changed/);
    f.replaceUpstreamTrust(false);
    await assert.rejects(startPublicIngress({ ...f.ingress, hnsRedirect: h, upstreamCaSha256: "0".repeat(64),
      configurationFile: join(f.root, "config", "untrusted") }, f.lease, () => f.lease.assertHeld()), /ingress_upstream_trust_changed/);
  } finally {
    await f.close();
  }
});
