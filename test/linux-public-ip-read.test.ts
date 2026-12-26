import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity, connect } from "node:tls";

const ip = "127.0.0.1";
const name = "page.example";
const origin = "https://" + name;
const snapshot = '{"posts":[{"id":"fixture"}]}';

async function isolatedCaddy() {
  assert.equal(process.platform, "linux");
  assert.notEqual(await readlink("/proc/self/ns/net"), await readlink("/proc/1/ns/net"));
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  assert(networkInterfaces().lo?.every(address => address.internal));
  const binary = process.env.PIRATE_CADDY_BINARY;
  const digest = "a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf";
  assert(binary);
  assert.equal(process.env.PIRATE_CADDY_SHA256, digest);
  assert.equal(createHash("sha256").update(await readFile(binary)).digest("hex"), digest);
  return binary;
}

// Adapt only. This input never goes to a listener or a certificate manager.
test("the pinned adapter retains one explicit shortlived IP issuer with HTTP challenge only", async () => {
  const binary = await isolatedCaddy();
  const config = JSON.parse(execFileSync(binary, ["adapt", "--adapter", "caddyfile", "--config", "-"], {
    encoding: "utf8", timeout: 5000, env: {}, input: `{
  admin off
  persist_config off
  auto_https disable_redirects
  skip_install_trust
  storage file_system /unused/fixture
  servers {
    protocols h1
  }
}
https://192.0.2.1 {
  bind 127.0.0.1
  tls {
    renewal_window_ratio 0.5
    issuer acme {
      dir https://issuer.invalid/directory
      profile shortlived
      disable_tlsalpn_challenge
    }
  }
  respond 403
}
`,
  }));
  assert.equal(config.admin.disabled, true);
  assert.equal(config.storage.root, "/unused/fixture");
  const { servers } = config.apps.http;
  assert.equal(Object.keys(servers).length, 1);
  const server = servers[Object.keys(servers)[0]];
  assert.deepEqual(server.listen, ["127.0.0.1:443"]);
  assert.deepEqual(server.protocols, ["h1"]);
  assert.equal(server.automatic_https.disable_redirects, true);
  const { policies } = config.apps.tls.automation;
  assert.equal(policies.length, 1);
  const [policy] = policies;
  assert.deepEqual(policy.subjects, ["192.0.2.1"]);
  assert.equal(policy.renewal_window_ratio, 0.5);
  assert(!policy.on_demand);
  assert.equal(policy.issuers.length, 1);
  const [issuer] = policy.issuers;
  assert.equal(issuer.module, "acme");
  assert.equal(issuer.ca, "https://issuer.invalid/directory");
  assert.equal(issuer.test_ca, undefined);
  assert.equal(issuer.profile, "shortlived");
  assert.equal(issuer.challenges["tls-alpn"].disabled, true);
  assert(!issuer.challenges.http?.disabled && !issuer.challenges.dns);
});

// Direct, fresh HTTP/1.1 over verified TLS. No proxy, cookie jar or redirect handling.
// Send the exact wire headers only after identity verification succeeds.
async function read(port: number, ca: Buffer, headers: string[], line = "GET /api/feed",
  servername = "", identity = servername || ip) {
  const socket = connect({ host: ip, port, ca, servername, rejectUnauthorized: true,
    checkServerIdentity: (_, peer) => checkServerIdentity(identity, peer) });
  socket.setTimeout(3000, () => socket.destroy(Error("TLS read timeout")));
  try {
    await once(socket, "secureConnect");
    assert(socket.authorized);
    const leaf = socket.getPeerX509Certificate()!;
    socket.write([line + " HTTP/1.1", ...headers, "Connection: close", "", ""].join("\r\n"));
    let wire = "";
    for await (const chunk of socket) wire += chunk;
    const [head, body] = wire.split("\r\n\r\n");
    assert.doesNotMatch(head, /^(location|set-cookie|access-control-allow-credentials):/im);
    return { status: Number(head.split(" ")[1]), head, body, leaf };
  } finally {
    socket.destroy();
  }
}

async function ports() {
  const reservations = [createServer(), createServer()];
  try {
    for (const server of reservations) await once(server.listen(0, ip), "listening");
    return reservations.map(server => (server.address() as AddressInfo).port);
  } finally {
    await Promise.all(reservations.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
}

function listeners(port: number, namedPort: number, strict: boolean, root: string) {
  const server = (port: number, strict_sni_host: boolean, routes: object[]) => ({
    listen: [ip + ":" + port], protocols: ["h1"], strict_sni_host,
    automatic_https: { disable: true }, tls_connection_policies: [{}], routes,
  });
  const feed = {
    match: [{
      method: ["GET"],
      expression: [
        '{http.request.tls.server_name} == ""',
        '{http.request.hostport} in ["127.0.0.1", "127.0.0.1:443"]',
        '{http.request.orig_uri} == "/api/feed"',
        '{http.request.header.Origin} == "https://page.example"',
      ].join(" && "),
      header: { "Sec-Fetch-Mode": ["cors"], "Sec-Fetch-Dest": ["empty"],
        Cookie: null, Authorization: null, "Proxy-Authorization": null, Referer: null },
    }],
    handle: [
      { handler: "headers", response: { set: {
        "Access-Control-Allow-Origin": [origin], "Cache-Control": ["no-store"], "Content-Type": ["application/json"],
      } } },
      { handler: "file_server", root: join(root, "public") },
    ],
  };
  const respond = (status_code: number) => ({ handle: [{ handler: "static_response", status_code }] });
  return {
    admin: { disabled: true },
    apps: {
      tls: { certificates: { load_files: ["ip", "named"].map(id => ({
        certificate: join(root, id + ".crt"), key: join(root, id + ".key"),
      })) } },
      http: { servers: {
        anonymous: server(port, strict, [feed, respond(403)]),
        named: server(namedPort, true, [{ match: [{ host: [name] }], ...respond(204) }, respond(403)]),
      } },
    },
  };
}

test("anonymous IP feed with empty SNI, strict named control and manual leaf replacement", { timeout: 45000 }, async t => {
  const binary = await isolatedCaddy();
  const root = await mkdtemp(join(tmpdir(), "ip-read-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await assert.rejects(readdir(root), { code: "ENOENT" });
  });
  const env = { HOME: root, XDG_DATA_HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root };
  async function issue(id: string, san: string) {
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-nodes", "-days", "1", "-subj", "/CN=fixture.invalid", "-addext", "subjectAltName=" + san,
      "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", id + ".key", "-out", id + ".crt"],
    { cwd: root, env, timeout: 5000, stdio: "pipe" });
    return readFile(join(root, id + ".crt"));
  }
  const named = await issue("named", "DNS:" + name);
  const first = await issue("ip", "IP:" + ip);
  const [port, namedPort] = await ports();
  const directory = join(root, "public/api");
  await mkdir(directory, { recursive: true });
  const file = join(directory, "feed");
  await writeFile(file, snapshot, { mode: 0o444 });
  const host = "Host: " + ip;
  const page = "Origin: " + origin;
  const background = ["Sec-Fetch-Mode: cors", "Sec-Fetch-Dest: empty"];
  const headers = [host, page, ...background];
  const config = join(root, "listeners.json");

  async function run(check: () => Promise<void>) {
    const child = spawn(binary, ["run", "--config", config], { cwd: root, env, stdio: ["ignore", "ignore", "inherit"] });
    const exited = once(child, "exit");
    try {
      for (let i = 0; ; i++) {
        try {
          assert.equal((await read(namedPort, named, ["Host: " + name], "GET /", name)).status, 204);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || child.exitCode !== null || i >= 80) throw error;
          await delay(40);
        }
      }
      assert.equal((await read(namedPort, named, [host], "GET /", name)).status, 421);
      await check();
      assert.equal(child.exitCode, null);
      assert.deepEqual(await readdir(join(root, "public"), { recursive: true }), ["api", "api/feed"]);
      assert.equal(await readFile(file, "utf8"), snapshot);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      for (const p of [port, namedPort]) await assert.rejects(read(p, first, headers), { code: "ECONNREFUSED" });
    }
  }

  async function accepted(cert: Buffer, authority = host) {
    const { status, leaf, head, body } = await read(port, cert, [authority, page, ...background]);
    assert.equal(status, 200);
    assert.equal(leaf.checkIP(ip), ip);
    assert.equal(leaf.fingerprint256, new X509Certificate(cert).fingerprint256);
    assert.deepEqual(head.split("\r\n").filter(line => /^access-control-allow-origin:/i.test(line)),
      ["Access-Control-Allow-Origin: " + origin]);
    assert.match(head, /^cache-control: no-store$/im);
    assert.match(head, /^content-type: application\/json$/im);
    assert.equal(body, snapshot);
    return leaf;
  }

  await writeFile(config, JSON.stringify(listeners(port, namedPort, true, root)));
  await run(async () => {
    assert.equal((await read(port, first, headers)).status, 421);
    t.diagnostic("Strict SNI returned 421 for empty SNI and an IP Host");
  });

  // Only the disposable IP listener changes. Its route checks both authorities.
  await writeFile(config, JSON.stringify(listeners(port, namedPort, false, root)));
  await run(async () => {
    await accepted(first);
    await accepted(first, host + ":443");
    for (const denied of [
      ["Host: " + name, page, ...background], [host + ":444", page, ...background],
      [host, ...background], [host, "Origin: https://foreign.example", ...background],
      [...headers, "Origin: https://foreign.example"], [...headers, "Cookie: fixture=1"],
      [...headers, "Authorization: Bearer fixture"], [...headers, "Proxy-Authorization: fixture"],
      [...headers, "Referer: " + origin + "/"], [host, page, "Sec-Fetch-Mode: navigate", "Sec-Fetch-Dest: document"],
    ]) {
      const reply = await read(port, first, denied);
      assert.equal(reply.status, 403, denied.join(", "));
      assert.doesNotMatch(reply.head, /^access-control-allow-origin:/im);
      assert(!reply.body.includes(snapshot));
    }
    for (const line of ["GET /", "GET /api/feed?extra", "POST /api/feed", "PUT /api/feed", "DELETE /api/feed"])
      assert.equal((await read(port, first, headers, line)).status, 403, line);
    for (const malformed of [headers.slice(1), [...headers, host]])
      assert.equal((await read(port, first, malformed)).status, 400);
    assert.equal((await read(port, named, headers, "GET /api/feed", name)).status, 403);
    // A trusted named certificate still cannot authenticate the IP.
    await assert.rejects(read(port, named, headers, "GET /api/feed", name, ip), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    await assert.rejects(read(port, named, headers), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    t.diagnostic("Exact IP read passed with named strict SNI intact and invalid requests denied");
  });

  // Replace the files and client trust explicitly. No automated renewal is involved.
  const movePair = async (from: string, to: string) => {
    for (const suffix of [".crt", ".key"]) await rename(join(root, from + suffix), join(root, to + suffix));
  };
  await movePair("ip", "old");
  const second = await issue("ip", "IP:" + ip);
  assert.notEqual(new X509Certificate(first).fingerprint256, new X509Certificate(second).fingerprint256);
  await run(async () => {
    await accepted(second);
    await assert.rejects(read(port, first, headers), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });
  await run(async () => {
    await accepted(second);
    t.diagnostic("Replacement persisted across restart");
  });
  await movePair("old", "ip");
  await run(async () => {
    await assert.rejects(read(port, second, headers), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    t.diagnostic("Updated client trust rejected the restored stale leaf");
  });
});
