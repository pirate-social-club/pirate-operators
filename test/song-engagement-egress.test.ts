import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { composeHost, type HostFacts } from "../deploy/linux/web2-host-compose.ts";
import type { HostIdentities } from "../deploy/linux/web2-host-keys.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { rewardProgramScope } from "../packages/rewards/validation.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { a, h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";
import { songMigrations, writeSongPlan } from "./fixtures/web2-song-migrations.ts";

// A missing bridge or verifier strands discussion. An overbroad grant could
// enable prize traffic, trust a supplied URL, or reopen a returned community.
// Sharing an app must preserve both scopes and the original prize policy.
const very = ["https://bridge.very.org", "https://verify.very.org"];
const baseOrigins = ["https://community.example", "https://rpc.example", "https://one.example", "https://two.example",
  "https://managed.example", "https://recognition.example", "https://api.elevenlabs.io"];
const name = "SONG_ENGAGEMENT_PROFILE_JSON";

async function fixture(t: TestContext, features: HostFacts["features"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "song-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = (path: string) => join(root, path);
  for (const tool of ["ca", "caddy", "docker"]) await writeFile(at(tool), tool);
  const migrations = songMigrations(["0002_first_song.sql", "0030_quicknet.sql", "0033_song_engagement.sql"]);
  const files = await writeSongPlan(root, migrations);
  for (const file of ["application.mjs", "operator.mjs", "source/services/community-application.ts"]) files[file] = hash(file);
  const bootstrap = { root: at("release"), sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), files,
    artifactDigest: h("1"), sourceDigest: h("2"), imageId: "sha256:" + "3".repeat(64) } as unknown as Web2BootstrapRelease;
  const hostname = "community.example", communityKey = h("a");
  const identities: HostIdentities = {
    schema: "pirate.web2-host-identities/1", hostname, communityKey, communityId: directoryInstanceId(6343, communityKey),
    durableScope: hash("store"), rewardsProgramId: h("b"), upstreamCaSha256: hash("ca"), swarmTokenSha256: hash("unused"),
    addresses: { publisher: a("4"), operator: a("5"), "live-feed": a("6") },
  };
  const facts: HostFacts = {
    schema: "pirate.web2-host-facts/1", hostname, installationId: "community-example", features,
    serverIpv4: "192.0.2.1", serviceUser: "pirate", daemonId: "ENGINE", containerName: "community",
    network: "a".repeat(64), containerConfig: { User: "1000:1000" }, units: { web: "web.service", agent: "agent.service" },
    ports: { front: 8789, inner: 8790, upstream: 31443 },
    paths: { state: at("state"), plans: at("state/plans"), keys: at("keys"), runtime: at("run"), issuer: at("issuer"),
      signed: at("signed"), systemd: at("units"), canonicalCa: at("ca"), caddy: at("caddy"),
      docker: at("docker"), dockerSocket: at("docker.sock"), tools: root },
  };
  const services = await hostServicesFixture(identities.communityId, features), now = Date.now();
  const compose = async (songEngagement?: object, returning?: true) => (await composeHost({
    facts: { ...facts, returning }, services: songEngagement ? { ...services, songEngagement } : services,
    identities, bootstrap, now, issuer: { issuerDigest: hash("issuer"), trust: { keyId: "host", spki: "spki" } },
  })).provision.bindingPolicyBody;
  return { compose, identities, services };
}

test("discussion adds only the public request on return and the two Very origins on fresh setup", async t => {
  const { compose, identities, services } = await fixture(t, []);
  const ordinary = await compose();
  const origins = ordinary.graph.allowedOrigins;
  assert.deepEqual(origins, baseOrigins);
  assert(!ordinary.graph.applicationBindings.some(row => row.name === name));
  const request = { requested: true, veryAppId: "discussion" };
  const disabled = { enabled: false, veryAppId: request.veryAppId };
  assert.deepEqual((await compose(disabled)).graph.allowedOrigins, origins);
  assert.deepEqual((await compose(undefined, true)).graph.allowedOrigins, origins);
  assert.deepEqual((await compose(disabled, true)).graph.allowedOrigins, origins);
  const policy = await compose(request);
  assert.equal(policy.privatePracticeTemplate, undefined);
  const { applicationBindings } = policy.graph;
  const rows = applicationBindings.filter(row => row.name === name);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0]!.text!), {
    schema: "pirate.song-engagement/1", requested: true, purpose: "song-engagement", appId: request.veryAppId,
    communityId: identities.communityId, scope: songEngagementScope(identities.communityId), rewardsAppId: null, rewardsScope: null,
  });
  assert.deepEqual(policy, { ...ordinary, graph: { ...ordinary.graph, allowedOrigins: [...origins, ...very],
    applicationBindings: [...ordinary.graph.applicationBindings, { name, text: rows[0]!.text }] } });
  // The returned policy carries the same request, with no transport, store authority or extra origins.
  assert.deepEqual(await compose(request, true), { ...policy, graph: { ...policy.graph, allowedOrigins: origins } });
  for (const change of [{ requested: false }, { veryAppId: "" }, { enabled: true }, { fetcher: "service" }, { origin: very[0] }])
    for (const returning of [undefined, true] as const)
      await assert.rejects(compose({ ...request, ...change }, returning), /host_setup_song_engagement_invalid|invalid_fields/);
  services.communityId = h("b");
  await assert.rejects(compose(request, true), /host_setup_services_community_mismatch/);
});

test("one app for prizes and discussion keeps prize access unchanged and purposes separate", async t => {
  const { compose, identities, services } = await fixture(t, ["karaoke", "rewards"]);
  const prizes = await compose();
  const veryAppId = services.rewards!.veryAppId;
  assert(!prizes.graph.applicationBindings.some(row => row.name === name));
  assert.deepEqual(prizes.graph.allowedOrigins, [...baseOrigins, ...very, "https://api.drand.sh", "https://api2.drand.sh",
    "https://api3.drand.sh", new URL(services.rewards!.rpcUrl).origin]);
  assert.deepEqual((await compose({ enabled: false, veryAppId: "other" })).graph.allowedOrigins, prizes.graph.allowedOrigins);
  const request = { requested: true, veryAppId };
  const both = await compose(request);
  const rows = both.graph.applicationBindings.filter(row => row.name === name);
  assert.equal(rows.length, 1);
  const profile = JSON.parse(rows[0]!.text!);
  assert.equal(profile.appId, veryAppId);
  assert.equal(profile.rewardsAppId, veryAppId);
  assert.equal(profile.scope, songEngagementScope(identities.communityId));
  assert.equal(profile.rewardsScope, rewardProgramScope(identities.rewardsProgramId).externalNullifier);
  assert.notEqual(profile.scope, profile.rewardsScope);
  assert.deepEqual(both, { ...prizes, graph: { ...prizes.graph,
    applicationBindings: [...prizes.graph.applicationBindings, { name, text: rows[0]!.text }] } });
  assert.deepEqual(await compose(request, true), both);
  for (const returning of [undefined, true] as const)
    await assert.rejects(compose({ enabled: false, veryAppId }, returning), /host_setup_song_engagement_invalid/);
});
