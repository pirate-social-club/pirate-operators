import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

// A fresh example can lose its request, accept a mistyped ID or pass review
// on prize origins alone. A different post or a read-only thread can look ready.
test("the first-install guide checks the agreed discussion app and published song", async t => {
  const guide = await readFile("docs/BARE-SERVER-GUIDE.md", "utf8");
  const examples = Array.from(guide.matchAll(/^[ \t]*```json[ \t]*\r?\n([\s\S]*?)^[ \t]*```/gm),
    match => JSON.parse(match[1]!)).filter(row => row?.schema === "pirate.web2-host-services/1");
  assert.equal(examples.length, 1);
  const request = examples[0].songEngagement;
  assert.ok(request);
  assert.equal(request.requested, true);

  // Run only the published jq programs. No shell, server commands or HTTP.
  const filters = new Map<string, string>();
  for (const [, id, block] of guide.matchAll(/^[ \t]*```sh discussion-(\w+)\r?\n([\s\S]*?)^[ \t]*```/gm)) {
    const program = block!.match(/\bjq\b[^']*'([^']+)'/)?.[1];
    assert.ok(id && program && !filters.has(id));
    filters.set(id, program);
  }
  function check(id: string, args: Record<string, string>, data: unknown, expected: boolean) {
    const program = filters.get(id);
    assert.ok(program, id);
    const options = Object.entries(args).flatMap(([key, value]) => ["--arg", key, value]);
    const run = spawnSync("jq", ["-es", ...options, program], { input: JSON.stringify(data), encoding: "utf8" });
    if (run.error) throw run.error;
    assert.equal(run.status, expected ? 0 : 1, id + " " + run.stderr);
    assert.equal(run.stdout.trim(), String(expected), id);
  }

  for (const features of [[], ["karaoke", "rewards"]] as HostFacts["features"][]) {
    // Only the example's discussion section goes into the host fixture.
    // The prize profile here exercises ID choices, without a drawing sender.
    const { compose, identities, services } = await fixture(t, features);
    const community = identities.communityId, prize = services.rewards?.veryAppId ?? "";
    const app = "approved-discussion", wanted = { community, app, prize };
    const input = (songEngagement?: object) => ({ ...services, songEngagement });
    const provision = async (row?: object) => ({ bindingPolicyBody: await compose(row) });
    await assert.rejects(compose(request), /host_setup_placeholder_in_song_engagement_very_app_id/);
    check("input", wanted, input(request), false);
    check("input", wanted, input({ requested: true }), false);
    check("input", { ...wanted, app: "bad.id" }, input({ ...request, veryAppId: "bad.id" }), false);
    for (const row of [undefined, { enabled: false, veryAppId: app }, { ...request, veryAppId: "other-valid-app" }]) {
      check("input", wanted, input(row), false);
      check("policy", wanted, await provision(row), false);
    }
    for (const agreed of prize ? [app, prize] : [app]) {
      const args = { ...wanted, app: agreed };
      const row = { ...request, veryAppId: agreed };
      check("input", args, input(row), true);
      const prepared = await provision(row);
      check("policy", args, prepared, true);
      const graph = prepared.bindingPolicyBody.graph;
      const binding = graph.applicationBindings.find(item => item.name === name)!;
      const profile = JSON.parse(binding.text!);
      binding.text = JSON.stringify({ ...profile, appId: undefined });
      check("policy", args, prepared, false);
      if (prize) {
        binding.text = JSON.stringify({ ...profile, rewardsScope: profile.scope });
        check("policy", args, prepared, false);
      } else {
        binding.text = JSON.stringify(profile);
        graph.applicationBindings.push(binding);
        check("policy", args, prepared, false);
      }
    }
  }

  const community = h("a"), post = h("b");
  const page = { communityId: community, postId: post, participation: true };
  check("public", { community, post }, page, true);
  check("public", { community, post }, { ...page, postId: h("c") }, false);
  check("public", { community, post }, { ...page, communityId: h("d") }, false);
  check("public", { community, post }, { ...page, participation: undefined }, false);
});
