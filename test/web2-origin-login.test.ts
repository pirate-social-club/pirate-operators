import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWeb2DnsSetup } from "../apps/community-wizard/server/web2-dns-setup.ts";
import { validateLoginChallenge } from "../deploy/linux/actual-login-probe.ts";
import { evaluateProvisioningInputsPreflight } from "../deploy/linux/web2-provisioning-preflight.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { hostedOriginFixture } from "./fixtures/web2-hosted-origin.ts";

for (const [host, available] of [
  // A URL can hold an underscore, a community name cannot.
  ["site_test.example", false],
  ["site.hns-test", true],
  ["club.jazleeuw", true],
  ["club.77c", true],
  ["club.18p", true],
  ["site-test.example", true],
  ["site.example", true],
  // Challenge construction only. No numeric DNS or installation claim.
  ["192.0.2.10", true],
] as const) {
  test(`Web2 health agrees with the ordinary challenge at ${host}`, async (t) => {
    const origin = "https://" + host;
    const { db, media, dispose } = await communityRuntime();
    t.after(dispose);
    const { config, profile } = await web2DirectoryFixture(1, "", undefined, {
      chainId: 6343, controller: a("4"),
    });
    config.app.origin = origin;
    config.feed.endpoint = origin + "/api/feed";
    const env = {
      DB: db, MEDIA: media, COMMUNITY_NAME: config.app.label, APPLICATION_PROFILE_HASH: h("a"),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify({
        schema: "pirate.community-deployment/2", name: config.app.label, origin,
        planId: "a".repeat(64), postingPeriod: "2026-12", rpcUrl: "https://rpc.example",
        ipfsGateways: ["https://ipfs.example"], managedOrigin: "https://managed.example",
        directoryProfile: web2ProfileDocument(profile),
        posts: { address: config.postsContract, runtimeCodeHash: h("b"), deploymentBlock: "1" },
        freshness: { maxSafeBlockAgeSeconds: "300" },
      }),
    } as CommunityEnv;
    const request = (path: string, init?: RequestInit) => communityFetch(
      new Request(origin + path, init), env, {
        configuration: async () => config,
        freshConfiguration: async () => config,
        verifyLogin: async () => assert.fail("no verification expected"),
        creatorHealth: async () => assert.fail("no creator service expected"),
      },
    );
    const count = () => db.prepare("SELECT COUNT(*) AS n FROM login_challenges").first("n");
    const health = await request("/health");
    const report = await health.json() as { signIn: string };
    assert.equal(health.status, 200, JSON.stringify(report));
    assert.equal(await count(), 0);
    const address = a("7");
    const challenge = await request("/api/auth/challenge", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ address }),
    });
    if (available) {
      assert.equal(challenge.status, 200);
      const value = await challenge.json();
      assert.deepEqual(validateLoginChallenge(value, address, {
        origin, communityId: config.communityId, chainId: 6343,
        contract: config.postsContract, publicationPolicy: h("c"),
      }), value);
      assert.equal(await count(), 1);
    } else {
      assert.equal(challenge.status, 503);
      assert.deepEqual(await challenge.json(), { error: "community_service_unavailable" });
      assert.equal(await count(), 0);
    }
    assert.equal(report.signIn, available ? "available" : "unavailable");
    for (const path of ["/api/capabilities/opening", "/api/capabilities"]) {
      const response = await request(path);
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { signIn: boolean }).signIn, available);
    }
  });
}

test("Web2 refuses an incompatible replacement before saving a DNS challenge", async (t) => {
  const f = await hostedOriginFixture(t);
  f.inputs.dns = await createWeb2DnsSetup({ directory: f.directory });
  await f.restart();
  const saved = await f.send("dns-select", { name: "Audio", hostname: " Site-Test.Example. " });
  assert.equal(saved.dns?.selection?.hostname, "site-test.example");
  await assert.rejects(f.send("dns-select", { name: "Audio", hostname: " Site.0x1. " }),
    /web2_sign_in_origin_unsupported/);
  assert.deepEqual((await createWeb2DnsSetup({ directory: f.directory })).snapshot(), saved.dns);
});

test("a previously verified incompatible selection stops before wallet or enrollment and can be cleared", async (t) => {
  const f = await hostedOriginFixture(t);
  const hostname = "site.0x1";
  const path = join(f.directory, "web2-dns-original.json");
  const dns = await createWeb2DnsSetup({
    directory: f.directory,
    resolver: {
      resolveTxt: async () => [[dns.snapshot().challenge!.value]],
      resolve4: async () => [],
      resolve6: async () => [],
    },
  });
  await dns.select({ name: "Audio", hostname: "site.example" });
  const verified = await dns.check();
  const original = await readFile(path, "utf8");
  await writeFile(path, original.replaceAll("site.example", hostname));
  f.inputs.dns = await createWeb2DnsSetup({ directory: f.directory });
  f.inputs.signingOrigin = "https://signing.example";
  f.inputs.checkSigningOrigin = async () => assert.fail("wallet preflight reached");
  assert.equal((await f.restart()).dns?.verifiedHostname, hostname);
  await assert.rejects(f.send("signing-preflight", { openerOrigin: "http://127.0.0.1:4173" }),
    /web2_sign_in_origin_unsupported/);
  await assert.rejects(f.prepare(), /web2_sign_in_origin_unsupported/);
  assert.equal(f.preparations.length, 0);
  const cleared = await f.send("dns-clear", { hostname, challenge: verified.challenge!.value });
  assert.equal(cleared.dns?.selection, null);
});

test("provisioning checks the bound sign-in origin independently of a matching DNS answer", async () => {
  for (const [origin, status] of [
    ["https://club.7", "REFUSE_MISMATCH"],
    ["https://club.0x1", "REFUSE_MISMATCH"],
    ["https://club", "REFUSE_MISMATCH"],
    ["https://club.77c", "PASS"],
    ["https://site-test.example/path", "REFUSE_MISMATCH"],
    ["https://site-test.example", "PASS"],
  ]) {
    const report = await evaluateProvisioningInputsPreflight({
      lifetimes: { bindingPolicyBody: { origin } },
      dns: { hostname: "site-test.example", expectedIps: ["192.0.2.10"] },
    }, { resolveDns: async () => ["192.0.2.10"], fetch: async () => assert.fail("unexpected network") });
    assert.equal(report.rows.find((r) => r.check === "host_resolution")?.status, "PASS");
    assert.equal(report.rows.find((r) => r.check === "ordinary_sign_in")?.status, status);
  }
});

for (const pinned of [true, false]) {
  test(`an incompatible ${pinned ? "pinned" : "dynamic"} application origin stops before reserving a name`, async (t) => {
    const f = await hostedOriginFixture(t);
    const ports = f.inputs.hostedOrigin!;
    ports.issuer.zone = "hosted.0x1";
    f.state.origin = "https://site-17.hosted.0x1";
    if (pinned) ports.expectedOrigin = f.state.origin;
    f.inputs.signingOrigin = "https://signing.example";
    let probes = 0;
    f.inputs.checkSigningOrigin = async () => { probes++; };
    await f.restart();
    const preflight = await f.send("signing-preflight", { openerOrigin: "http://127.0.0.1:4173" })
      .catch((error) => error.code);
    const prepared = await f.prepare({ kind: "ens", name: "sound.eth" }).catch((error) => error.code);
    assert.deepEqual({ reservations: f.attempts.length, pins: f.pins.length, enrollments: f.preparations.length },
      { reservations: 0, pins: 0, enrollments: 0 });
    // Every name a pinned origin can hold is one that a sign-in text can name,
    // so this one already fails as an address of the zone.
    assert.equal(prepared, pinned ? "web2_origin_zone_invalid" : "web2_sign_in_origin_unsupported");
    if (!pinned) assert.deepEqual({ probes, preflight }, { probes: 0, preflight: "web2_sign_in_origin_unsupported" });
    assert.equal((await f.restart()).communityAddress, null);
  });
}
