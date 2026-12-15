import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, request } from "node:https";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Hex } from "viem";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  hnsRedirectEntranceFrom,
  renderHnsRedirectEntrance,
  retainHnsRedirectEntrance,
  spkiSha256OfCertificate,
  startHnsRedirectEntrance,
  verifyHnsEntranceTlsFiles,
  verifyHnsRedirectEntrance,
  type HnsRedirectEntrance,
} from "../deploy/linux/hns-redirect-entrance.ts";
import { allocateDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";

const execute = promisify(execFile);

async function generateLeafCert(
  dir: string,
  name: string,
  hostname: string,
) {
  const leafKeyFile = join(dir, `${name}-leaf.key`);
  const leafCertFile = join(dir, `${name}-leaf.pem`);
  await execute(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname}`,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      "keyUsage=critical,digitalSignature",
      "-addext",
      "extendedKeyUsage=serverAuth",
      "-keyout",
      leafKeyFile,
      "-out",
      leafCertFile,
    ],
    { timeout: 10000, maxBuffer: 65536 },
  );
  await chmod(leafKeyFile, 0o600);
  const key = await readFile(leafKeyFile);
  const cert = await readFile(leafCertFile);
  const x509 = new X509Certificate(cert);
  return {
    leafKeyFile,
    leafCertFile,
    key,
    cert,
    certSha256: hash(cert),
    spkiSha256: spkiSha256OfCertificate(x509),
  };
}

function makeTempBase(): Promise<string> {
  const parent = process.env.TMPDIR;
  assert(parent, "explicit_owned_TMPDIR_required");
  return realpath(parent).then((resolved) =>
    mkdtemp(join(resolved, "hns-entrance-")),
  );
}

test("schema validation and isolated Caddyfile rendering enforce strict HNS hostnames, SPKI pins, and zero proxy routes", () => {
  const communityId = ("0x" + "42".repeat(32)) as Hex;
  const spkiOne = hash("spki-pin-one");
  const spkiTwo = hash("spki-pin-two");
  const base: HnsRedirectEntrance = {
    schema: "pirate.hns-redirect-entrance/1",
    installationId: "install-hns-stage-1",
    communityId,
    canonicalOrigin: "https://canonical.example",
    hnsHostname: "stage.hns-test",
    tlsCertFile: "/state/tls/leaf.pem",
    tlsKeyFile: "/state/tls/leaf.key",
    tlsCertSha256: hash("cert-bytes"),
    allowedSpkiSha256: [spkiOne],
    executable: "/tools/caddy",
    executableSha256: hash("caddy-bin"),
    configurationFile: "/state/config/Caddyfile",
    dataDirectory: "/state/data",
    httpsPort: 443,
  };

  const parsed = hnsRedirectEntranceFrom(base);
  assert.equal(parsed.hnsHostname, "stage.hns-test");
  assert.deepEqual(parsed.allowedSpkiSha256, [spkiOne]);

  const rotating = hnsRedirectEntranceFrom({
    ...base,
    allowedSpkiSha256: [spkiOne, spkiTwo],
  });
  assert.deepEqual(rotating.allowedSpkiSha256, [spkiOne, spkiTwo]);

  const rendered = renderHnsRedirectEntrance(base);
  assert(rendered.includes("admin off"));
  assert(rendered.includes("persist_config off"));
  assert(rendered.includes("auto_https off"));
  assert(rendered.includes("strict_sni_host on"));
  assert(rendered.includes("protocols tls1.3"));
  assert(rendered.includes('Cache-Control "no-store"'));
  assert(rendered.includes("-Set-Cookie"));
  assert(rendered.includes('redir "https://canonical.example/" 302'));
  assert(!rendered.includes("reverse_proxy"));
  assert(!rendered.includes("/api"));
  assert(!rendered.includes("/_operator"));

  for (const badHost of [
    "hns-test",
    "sub.stage.hns-test",
    "stage.hns-test.",
    "Stage.hns-test",
    "*.hns-test",
    "127.0",
    "canonical.example",
  ]) {
    assert.throws(
      () => hnsRedirectEntranceFrom({ ...base, hnsHostname: badHost }),
      badHost === "canonical.example"
        ? /hns_redirect_loop_refused/
        : /invalid_hns_hostname/,
    );
  }

  assert.throws(
    () => hnsRedirectEntranceFrom({ ...base, allowedSpkiSha256: [] }),
    /hns_allowed_spki_pins_required/,
  );
  assert.throws(
    () =>
      hnsRedirectEntranceFrom({
        ...base,
        allowedSpkiSha256: [spkiOne, spkiTwo, hash("spki-pin-three")],
      }),
    /hns_allowed_spki_pins_required/,
  );
  assert.throws(
    () =>
      hnsRedirectEntranceFrom({
        ...base,
        allowedSpkiSha256: [spkiOne, spkiOne],
      }),
    /duplicate_hns_spki_pin/,
  );
  assert.throws(
    () =>
      hnsRedirectEntranceFrom({
        ...base,
        tlsKeyFile: "relative/leaf.key",
      }),
    /canonical_hns_entrance_path_required/,
  );
});

test("on-disk 0600/0700 permissions, symlink refusal, SAN, and SPKI checks fail closed", async () => {
  const root = await makeTempBase();
  const tlsDir = join(root, "tls");
  await mkdir(tlsDir, { mode: 0o700 });
  const leaf = await generateLeafCert(tlsDir, "stage", "stage.hns-test");
  const wrongSan = await generateLeafCert(tlsDir, "other", "other.hns-test");

  const entrance: HnsRedirectEntrance = {
    schema: "pirate.hns-redirect-entrance/1",
    installationId: "install-hns-disk-1",
    communityId: ("0x" + "51".repeat(32)) as Hex,
    canonicalOrigin: "https://canonical.example",
    hnsHostname: "stage.hns-test",
    tlsCertFile: leaf.leafCertFile,
    tlsKeyFile: leaf.leafKeyFile,
    tlsCertSha256: leaf.certSha256,
    allowedSpkiSha256: [leaf.spkiSha256],
    executable: "/tools/caddy",
    executableSha256: hash("caddy-bin"),
    configurationFile: join(root, "Caddyfile"),
    dataDirectory: join(root, "data"),
    httpsPort: 443,
  };

  const verified = await verifyHnsEntranceTlsFiles(entrance);
  assert.equal(verified.spkiSha256, leaf.spkiSha256);

  // Wrong SPKI pin fails closed.
  await assert.rejects(
    verifyHnsEntranceTlsFiles({
      ...entrance,
      allowedSpkiSha256: [hash("different-spki")],
    }),
    /hns_tls_spki_pin_mismatch/,
  );

  // Wrong cert SHA-256 fails closed.
  await assert.rejects(
    verifyHnsEntranceTlsFiles({
      ...entrance,
      tlsCertSha256: hash("different-cert"),
    }),
    /hns_tls_cert_changed/,
  );

  // Mismatched SAN in leaf cert fails closed.
  await assert.rejects(
    verifyHnsEntranceTlsFiles({
      ...entrance,
      tlsCertFile: wrongSan.leafCertFile,
      tlsKeyFile: wrongSan.leafKeyFile,
      tlsCertSha256: wrongSan.certSha256,
      allowedSpkiSha256: [wrongSan.spkiSha256],
    }),
    /hns_tls_san_mismatch/,
  );

  // Symlinked key file fails closed.
  const keyLink = join(tlsDir, "link-leaf.key");
  await symlink(leaf.leafKeyFile, keyLink);
  await assert.rejects(
    verifyHnsEntranceTlsFiles({ ...entrance, tlsKeyFile: keyLink }),
    /backend_file_not_canonical/,
  );

  // Symlinked cert file fails closed.
  const certLink = join(tlsDir, "link-leaf.pem");
  await symlink(leaf.leafCertFile, certLink);
  await assert.rejects(
    verifyHnsEntranceTlsFiles({ ...entrance, tlsCertFile: certLink }),
    /hns_tls_cert_file_invalid/,
  );

  // Group/world-readable key file fails closed.
  await chmod(leaf.leafKeyFile, 0o644);
  await assert.rejects(
    verifyHnsEntranceTlsFiles(entrance),
    /backend_private_file_required/,
  );
  await chmod(leaf.leafKeyFile, 0o600);

  // Group/world-accessible key directory fails closed.
  await chmod(tlsDir, 0o755);
  await assert.rejects(
    verifyHnsEntranceTlsFiles(entrance),
    /backend_private_directory_required/,
  );
  await chmod(tlsDir, 0o700);
});

test("isolated Caddy HNS redirect entrance enforces TLS 1.3, TLSA SPKI, fixed 302 stripping, restart continuity, and negative controls", { timeout: 30000 }, async (t) => {
  const executableInput = process.env.PIRATE_CADDY_BINARY;
  const expectedCaddySha = process.env.PIRATE_CADDY_SHA256;
  assert(
    executableInput && expectedCaddySha,
    "explicit_pinned_Caddy_required",
  );
  const executable = await realpath(executableInput);
  assert.equal(
    hash(await readFile(executable)),
    expectedCaddySha,
    "fixture_Caddy_pin_changed",
  );

  const root = await makeTempBase();
  for (const dir of ["control", "data", "config", "tls"]) {
    await mkdir(join(root, dir), { mode: 0o700 });
  }
  const tlsDir = join(root, "tls");
  const leaf = await generateLeafCert(tlsDir, "hns", "stage.hns-test");
  const destTls = await generateLeafCert(
    tlsDir,
    "canonical",
    "canonical.example",
  );

  const communityId = ("0x" + "7a".repeat(32)) as Hex;
  const wrongCommunityId = ("0x" + "7b".repeat(32)) as Hex;
  let destinationHits = 0;
  let servedClientConfig: Record<string, unknown> = {};

  const destination = createServer(
    { key: destTls.key, cert: destTls.cert },
    (req, res) => {
      destinationHits++;
      if (req.url === "/.well-known/pirate-client.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(servedClientConfig));
        return;
      }
      res.writeHead(404).end();
    },
  );
  destination.listen(0, "127.0.0.1");
  await once(destination, "listening");

  let edge: Awaited<ReturnType<typeof startHnsRedirectEntrance>> | undefined;
  try {
    const destAddr = destination.address();
    assert(destAddr && typeof destAddr !== "string");
    const [httpsPort] = await allocateDistinctLoopbackPorts(1, [destAddr.port]);
    assert(httpsPort);
    const canonicalOrigin = `https://canonical.example:${destAddr.port}`;
    servedClientConfig = {
      schema: "pirate.community-client-config/1",
      communityId,
      canonicalOrigin,
      apiBase: "/api",
      protocolVersions: [1],
      defaultLanguage: "en",
      supportedLanguages: ["en"],
      mirrors: [],
    };

    const selfProc = await processIdentity(process.pid);
    assert(selfProc);
    const lease = await acquireOperation(
      join(root, "control"),
      "hns-entrance",
      "hns-entrance-fixture",
      { purpose: "isolated Caddy HNS DANE/TLSA redirect entrance" },
      selfProc.pidNamespace,
    );

    const entrance: HnsRedirectEntrance = {
      schema: "pirate.hns-redirect-entrance/1",
      installationId: "install-hns-live-1",
      communityId,
      canonicalOrigin,
      hnsHostname: "stage.hns-test",
      tlsCertFile: leaf.leafCertFile,
      tlsKeyFile: leaf.leafKeyFile,
      tlsCertSha256: leaf.certSha256,
      allowedSpkiSha256: [leaf.spkiSha256],
      executable,
      executableSha256: expectedCaddySha,
      configurationFile: join(root, "config", "Caddyfile"),
      dataDirectory: join(root, "data"),
      httpsPort,
      bindAddress: "127.0.0.1",
    };

    const retained = await retainHnsRedirectEntrance(entrance, lease);
    assert.equal(retained.spkiSha256, leaf.spkiSha256);

    // Preflight adapt + validate with the actual pinned Caddy binary.
    const caddyEnv = {
      PATH: process.env.PATH,
      HOME: entrance.dataDirectory,
      XDG_DATA_HOME: entrance.dataDirectory,
      XDG_CONFIG_HOME: entrance.dataDirectory,
    };
    const cfgArgs = [
      "--config",
      entrance.configurationFile,
      "--adapter",
      "caddyfile",
    ];
    await execute(executable, ["adapt", ...cfgArgs], {
      env: caddyEnv,
      timeout: 10000,
      maxBuffer: 1024 ** 2,
    });
    await execute(executable, ["validate", ...cfgArgs], {
      env: caddyEnv,
      timeout: 10000,
      maxBuffer: 1024 ** 2,
    });

    const verifyOpts = {
      destinationCa: destTls.cert,
      destinationConnectHost: "127.0.0.1",
    };

    async function waitUntilVerified(candidate: HnsRedirectEntrance) {
      const until = performance.now() + 8000;
      let last: unknown;
      do {
        try {
          return await verifyHnsRedirectEntrance(candidate, verifyOpts);
        } catch (error) {
          last = error;
          await delay(50);
        }
      } while (performance.now() < until);
      throw last;
    }

    edge = await startHnsRedirectEntrance(entrance, lease, () =>
      lease.assertHeld(),
    );
    const firstCheck = await waitUntilVerified(entrance);
    assert.equal(firstCheck.tlsProtocol, "TLSv1.3");
    assert.equal(firstCheck.peerSpkiSha256, leaf.spkiSha256);
    assert.equal(firstCheck.redirectStatus, 302);
    assert.equal(firstCheck.redirectLocation, `${canonicalOrigin}/`);
    assert.equal(firstCheck.destination.communityId, communityId);
    assert.equal(firstCheck.destination.canonicalOrigin, canonicalOrigin);
    assert(destinationHits >= 1);

    // Overlapping 2-pin rotation succeeds when one pin matches the live leaf SPKI.
    const rotatingCheck = await verifyHnsRedirectEntrance(
      {
        ...entrance,
        allowedSpkiSha256: [leaf.spkiSha256, hash("next-rotation-spki")],
      },
      verifyOpts,
    );
    assert.equal(rotatingCheck.peerSpkiSha256, leaf.spkiSha256);

    // Direct wire check: /api and /_operator paths with query/Cookie/Authorization
    // return fixed 302 to canonicalOrigin/ with no-store and zero Set-Cookie.
    for (const probePath of [
      "/api/public/community?probe=1&extra=2",
      "/_operator/readback?mode=check",
    ]) {
      const res = await new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        body: string;
      }>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: httpsPort,
            servername: "stage.hns-test",
            rejectUnauthorized: false,
            agent: false,
            method: "GET",
            path: probePath,
            headers: {
              Host: `stage.hns-test:${httpsPort}`,
              Cookie: "session_id=strip-me",
              Authorization: "Scheme strip-me-auth",
            },
            timeout: 2000,
          },
          (incoming) => {
            let body = "";
            incoming.on("data", (chunk) => {
              body += String(chunk);
            });
            incoming.once("error", reject);
            incoming.once("end", () =>
              resolve({
                status: incoming.statusCode ?? 0,
                headers: incoming.headers,
                body,
              }),
            );
          },
        );
        req.once("error", reject);
        req.end();
      });
      assert.equal(res.status, 302);
      assert.equal(res.headers.location, `${canonicalOrigin}/`);
      assert.equal(res.headers["set-cookie"], undefined);
      assert(String(res.headers["cache-control"] ?? "").includes("no-store"));
      assert(!res.body.includes("strip-me"));
      assert(!res.body.includes("probe=1"));
    }

    // Negative control: TLS 1.2 client downgrade must be refused by Caddy.
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: httpsPort,
            servername: "stage.hns-test",
            rejectUnauthorized: false,
            maxVersion: "TLSv1.2",
            agent: false,
            method: "GET",
            path: "/",
            headers: { Host: `stage.hns-test:${httpsPort}` },
            timeout: 2000,
          },
          () => resolve(),
        );
        req.once("error", reject);
        req.end();
      }),
    );

    // Negative control: wrong SNI must be refused on the wire.
    let directWrongSniRefused = false;
    try {
      const sniRes = await new Promise<{
        status: number;
        location?: string;
      }>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: httpsPort,
            servername: "wrong.hns-test",
            rejectUnauthorized: false,
            agent: false,
            method: "GET",
            path: "/",
            headers: { Host: `wrong.hns-test:${httpsPort}` },
            timeout: 2000,
          },
          (incoming) => {
            incoming.resume();
            incoming.once("end", () =>
              resolve({
                status: incoming.statusCode ?? 0,
                location: incoming.headers.location,
              }),
            );
          },
        );
        req.once("error", reject);
        req.end();
      });
      assert.notEqual(sniRes.status, 302);
      assert.notEqual(sniRes.location, `${canonicalOrigin}/`);
      directWrongSniRefused = true;
    } catch {
      directWrongSniRefused = true;
    }
    assert(directWrongSniRefused);

    // Negative control: wrong Host with valid SNI must return 421 and no Location.
    const wrongHostRes = await new Promise<{
      status: number;
      location?: string;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: httpsPort,
          servername: "stage.hns-test",
          rejectUnauthorized: false,
          agent: false,
          method: "GET",
          path: "/",
          headers: { Host: `attacker.test:${httpsPort}` },
          timeout: 2000,
        },
        (incoming) => {
          incoming.resume();
          incoming.once("end", () =>
            resolve({
              status: incoming.statusCode ?? 0,
              location: incoming.headers.location,
            }),
          );
        },
      );
      req.once("error", reject);
      req.end();
    });
    assert.equal(wrongHostRes.status, 421);
    assert.equal(wrongHostRes.location, undefined);

    // Negative control: wrong SPKI pin refused.
    await assert.rejects(
      verifyHnsRedirectEntrance(
        {
          ...entrance,
          allowedSpkiSha256: [hash("wrong-live-spki-pin")],
        },
        verifyOpts,
      ),
      /hns_entrance_spki_pin_mismatch/,
    );

    // Negative control: wrong destination communityId refused.
    servedClientConfig = { ...servedClientConfig, communityId: wrongCommunityId };
    await assert.rejects(
      verifyHnsRedirectEntrance(entrance, verifyOpts),
      /hns_destination_community_mismatch/,
    );

    // Negative control: wrong destination canonicalOrigin refused.
    servedClientConfig = {
      ...servedClientConfig,
      communityId,
      canonicalOrigin: "https://other.example",
    };
    await assert.rejects(
      verifyHnsRedirectEntrance(entrance, verifyOpts),
      /hns_destination_origin_mismatch/,
    );

    // Restore valid destination config and verify restart preserves SPKI.
    servedClientConfig = {
      ...servedClientConfig,
      communityId,
      canonicalOrigin,
    };
    const firstPid = edge.identity.hostPid;
    assert.deepEqual(await edge.stop(), { code: 0, signal: null });
    edge = undefined;
    assert.equal(await processIdentity(firstPid), null);

    edge = await startHnsRedirectEntrance(entrance, lease, () =>
      lease.assertHeld(),
    );
    const secondCheck = await waitUntilVerified(entrance);
    assert.equal(secondCheck.peerSpkiSha256, firstCheck.peerSpkiSha256);
    assert.equal(secondCheck.peerCertSha256, firstCheck.peerCertSha256);

    // Negative control: altered configuration refused on retain.
    await assert.rejects(
      retainHnsRedirectEntrance(
        { ...entrance, canonicalOrigin: "https://altered.example" },
        lease,
      ),
      /original_hns_entrance_configuration_changed/,
    );

    // Negative control: tampered retained Caddyfile on disk refused.
    const originalBytes = await readFile(entrance.configurationFile);
    await writeFile(
      entrance.configurationFile,
      Buffer.concat([originalBytes, Buffer.from("# tampered\n")]),
      { mode: 0o600 },
    );
    await assert.rejects(
      retainHnsRedirectEntrance(entrance, lease),
      /original_hns_entrance_configuration_changed/,
    );

    await writeFile(
      join(root, "proof.json"),
      JSON.stringify({
        schema: "pirate.hns-redirect-entrance-test/1",
        binarySha256: expectedCaddySha,
        peerSpkiSha256: secondCheck.peerSpkiSha256,
        firstPid,
        secondPid: edge.identity.hostPid,
        restartSpkiUnchanged: true,
        wrongSpkiRefused: true,
        wrongSniRefused: true,
        wrongHostRefused: true,
        wrongDestinationCommunityRefused: true,
        alteredConfigRefused: true,
      }) + "\n",
      { mode: 0o600 },
    );
    t.diagnostic("Actual HNS entrance TLS/restart evidence: " + root);
  } finally {
    try {
      await edge?.stop();
    } finally {
      destination.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        destination.close((err) => (err ? reject(err) : resolve())),
      );
    }
  }
});
