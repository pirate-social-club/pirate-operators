// Run only under lowPortNamespace. The unchanged primary renderer uses wildcard
// sockets, so refuse even a down interface other than loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import { hash, processIdentity } from "../../deploy/linux/backend-state.ts";
import {
  inspectCommunityCapabilities, inspectCommunityHealth, inspectCommunityIngress, primaryStartupGate,
  renderPublicIngress, startPublicIngress,
} from "../../deploy/linux/public-ingress.ts";
import {
  ingressPortsInUse, openSharedIngressFiles, requirePrimaryAnswer, requireSharedPortAccess,
  verifySharedListeners, withoutCapabilities,
} from "../../deploy/linux/shared-ingress.ts";
import { composeHostIngress } from "../../deploy/linux/web2-host-compose.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { sharedLeaf } from "./shared-ingress.ts";

const interfaces = (await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2);
assert.deepEqual(interfaces.map(line => line.split(":")[0].trim()), ["lo"]);
await requireSharedPortAccess(true);
const f = await ingressFixture();
try {
  const state = join(f.root, "config"), hostname = "upstream.test";
  const primary = await sharedLeaf(f.root, "DNS:" + hostname, hostname);
  const ca = await readFile(primary.tlsCertFile);
  const facts = {
    schema: "pirate.web2-host-facts/1" as const, hostname, primary, features: [], serverIpv4: "127.0.0.1",
    paths: { state, caddy: f.ingress.executable }, ports: { upstream: Number(new URL(f.ingress.upstream).port) },
  };
  const identities = { hostname, upstreamCaSha256: f.ingress.upstreamCaSha256 };
  await assert.rejects(composeHostIngress({ ...facts, features: ["live"] }, identities), /hns_primary_live_refused/);
  await assert.rejects(composeHostIngress({ ...facts, redirect: primary }, identities), /hns_primary_selection_invalid/);
  await assert.rejects(composeHostIngress(facts, { ...identities, hostname: "other.test" }), /host_setup_facts_invalid/);
  const p = await composeHostIngress(facts, identities);
  assert.equal(p.origin, "https://upstream.test");
  assert.deepEqual(p.tls, { kind: "hns-primary", entrance: primary });
  assert.equal(p.executableSha256, process.env.PIRATE_CADDY_SHA256);
  await mkdir(join(state, "inputs"), { mode: 0o700 });
  await copyFile(f.ingress.upstreamCaFile, join(state, "inputs/upstream-ca.crt"));
  await mkdir(p.dataDirectory, { mode: 0o700 });
  const communityId = "0x" + "42".repeat(32), client = "/.well-known/pirate-client.json";
  const refusal = /hns_primary_trust_unavailable/;
  await assert.rejects(startPublicIngress(p, f.lease, () => f.lease.assertHeld(), communityId, { kind: "client" }), refusal);
  assert.equal(await ingressPortsInUse(p), false);
  const config = renderPublicIngress(p);
  await writeFile(p.configurationFile, config, { mode: 0o600, flag: "wx" });

  function read(path: string, localAddress = "127.0.0.1", host = hostname, trust = ca) {
    return new Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders;
      peerCertSha256: string }>((resolve, reject) => {
      request({ hostname: "127.0.0.1", port: 443, localAddress, path, servername: hostname, ca: trust,
        headers: { Host: host, "X-Pirate-Setup-Peer": "loopback" }, agent: false,
        signal: AbortSignal.timeout(5000) }, res => {
        const socket = res.socket as TLSSocket;
        assert(socket.authorized);
        assert.equal(socket.getProtocol(), "TLSv1.3");
        const peer = socket.getPeerX509Certificate()!;
        assert(peer.raw.equals(new X509Certificate(ca).raw));
        let body = "";
        res.on("data", chunk => { body += chunk; });
        res.once("error", reject);
        res.once("end", () => resolve({ status: res.statusCode!, body, headers: res.headers, peerCertSha256: hash(peer.raw) }));
      }).once("error", reject).end();
    });
  }

  const member = "127.0.0.2";
  const starts: string[] = [];
  const stale = primaryStartupGate(f.lease.directory);
  stale.release(); // A ready marker survived a previous shutdown.
  for (const interrupt of [true, false]) {
    const { files, peerCertSha256 } = await openSharedIngressFiles(p, config);
    const gate = primaryStartupGate(f.lease.directory);
    const [command, ...args] = withoutCapabilities("/proc/self/fd/7",
      ["run", "--config", "/proc/self/fd/6", "--adapter", "caddyfile"]);
    const child = spawn(command, args, {
      cwd: p.dataDirectory, env: { HOME: p.dataDirectory, XDG_CONFIG_HOME: p.dataDirectory, XDG_DATA_HOME: p.dataDirectory },
      stdio: ["ignore", "ignore", "inherit", ...files.map(file => file.fd), gate.fd],
    });
    const exited = once(child, "exit");
    const waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    f.setApplicationHandler(async (req, res) => {
      if (req.url === client) {
        waiting.resolve();
        await finish.promise;
        res.end(JSON.stringify({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin: "https://upstream.test" }));
      } else {
        res.end(JSON.stringify({ path: req.url, host: req.headers.host, peer: req.headers["x-pirate-setup-peer"] }));
      }
    });
    try {
      for (let i = 0; ; i++) {
        try { assert.equal((await read("/", member)).status, 503); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || child.exitCode !== null || i >= 80) throw error;
          await delay(40);
        }
      }
      const birth = await processIdentity(child.pid!);
      assert(birth);
      await verifySharedListeners(p, birth.hostPid);
      await assert.rejects(read("/", member, hostname, await readFile(p.upstreamCaFile)), /self.signed certificate/i);
      assert.equal((await read(client, member)).status, 503);
      assert.equal((await read(client, "127.0.0.1", hostname + ":444")).status, 421);
      const challenge = "/.well-known/pirate-community.json?enrollmentId=0x" + "11".repeat(32) +
        "&communityId=" + communityId + "&installationId=fixture&nonce=0x" + randomBytes(32).toString("hex");
      assert.equal((await read(challenge, member)).status, 503);
      const installation = await read(challenge);
      assert.equal(installation.status, 200);
      assert.deepEqual(JSON.parse(installation.body), { path: challenge, host: hostname, peer: "loopback" });
      const answer = read(client);
      // Interruption can close the socket before the test resumes.
      void answer.catch(() => {});
      await Promise.race([waiting.promise, answer.then(() => assert.fail("readback did not wait"))]);
      assert.equal((await read("/api/feed", member)).status, 503);
      if (interrupt) {
        child.kill("SIGKILL");
        await exited;
        await assert.rejects(answer, { code: "ECONNRESET" });
        starts.push("interrupted");
        continue;
      }
      finish.resolve();
      requirePrimaryAnswer(p, communityId, peerCertSha256, await answer);
      await verifySharedListeners(p, birth.hostPid);
      assert.deepEqual(await processIdentity(child.pid!), birth);
      gate.release();
      const feed = await read("/api/feed", member);
      assert.equal(feed.status, 200);
      assert.deepEqual(JSON.parse(feed.body), { path: "/api/feed", host: hostname, peer: "external" });
      assert.equal((await read("/_operator", member)).status, 404);
      await verifySharedListeners(p, birth.hostPid);
      assert.deepEqual(await processIdentity(child.pid!), birth);
      await assert.rejects(inspectCommunityIngress(p, communityId, true), refusal);
      await assert.rejects(inspectCommunityHealth(p), refusal);
      await assert.rejects(inspectCommunityCapabilities(p), refusal);
      starts.push("released");
    } finally {
      finish.resolve();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      gate.dispose();
      await Promise.all(files.map(file => file.close()));
      assert.throws(() => gate.release(), /primary_start_already_settled/);
      assert.equal(await ingressPortsInUse(p), false);
      assert.equal((await readdir(f.lease.directory)).filter(name => name.startsWith(".primary-")).length, 1);
    }
  }
  stale.dispose();
  assert.deepEqual((await readdir(f.lease.directory)).filter(name => name.startsWith(".primary-")), []);
  process.stdout.write(JSON.stringify(starts));
} finally {
  await f.close();
  await rm(f.root, { recursive: true, force: true });
}
