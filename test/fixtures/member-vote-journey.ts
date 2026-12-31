import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { Miniflare } from "miniflare";
import { parseSiweMessage } from "viem/siwe";
import { hash } from "../../deploy/linux/backend-state.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { requirePhoneKey } from "../../deploy/linux/phone-address.ts";
import { publicIngressFrom } from "../../deploy/linux/public-ingress.ts";
import { openProductionWeb2EnsMirror, readSignedWeb2EnsMirrorAdmission } from "../../deploy/linux/web2-ens-mirror.ts";
import type { HostIdentities } from "../../deploy/linux/web2-host-keys.ts";
import type { Web2HostProvisionConfig } from "../../deploy/linux/web2-host-provision.ts";
import { hostedEnrollmentStatusFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import type { Web2CommunityConfig } from "../../packages/community/web2-config-manifest.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { rewardProgramScope, web2RewardProfile } from "../../packages/rewards/validation.ts";
import { decrypt, encrypt } from "../../packages/rewards/very-transport.ts";
import { songEngagementVerifier, type SongServeAdmission } from "../../services/song-engagement-verifier.ts";
import { membershipStore, songEngagementScope } from "../../services/song-verification.ts";
import { proofFixture } from "../very-fixture.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { everyFeature } from "./every-feature.ts";
import { everyStart } from "./every-feature-start.ts";
import { mountMemberRequests } from "./member-path-application.ts";
import { pageOrigin, serveMemberSite, service } from "./member-path-site.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Controller, web2Other, web2Publisher } from "./web2-first-song-chain.ts";
import { hostedOriginFixture, roles } from "./web2-hosted-origin.ts";

type App = Awaited<ReturnType<typeof web2FirstSongFixture>>["application"];
type Receipt = { requestId: string; targetId: string; authorId: string };

async function register(t: TestContext, f: Awaited<ReturnType<typeof ingressFixture>>,
  provision: string, issuer: string, choicesPath: string, identitiesPath: string) {
  const rawProvision = await readFile(provision);
  const cfg: Web2HostProvisionConfig = JSON.parse(rawProvision.toString("utf8"));
  const { installationId, trust, ensMirrorAdmissionFile: admissionFile, bindingPolicyBody: body } = cfg;
  const { origin, ingress, preassignedCommunityKey, issuedAt, expiresAt } = body;
  assert(admissionFile && body.ensMirrorAdmissionSha256 && preassignedCommunityKey && issuedAt && expiresAt);
  assert.equal(installationId, body.installationId);
  assert.equal(installationId, body.graph.installationId);
  assert.equal(ingress.origin, origin);
  assert(ingress.phone && ingress.tls.kind === "hns-primary");
  const communityId = directoryInstanceId(6343, preassignedCommunityKey);
  // Supplied setup inputs: choices and its pinned services file.
  const chosen = JSON.parse(await readFile(choicesPath, "utf8")) as {
    schema: string; hostname: string; hostnameMode?: string; serverIpv4: string;
    communityKey?: string; ensName?: string; features: string[];
    services: { file: string; sha256: string };
  };
  const rawServices = await readFile(chosen.services.file);
  assert.equal(hash(rawServices), chosen.services.sha256);
  const selectedServices = JSON.parse(rawServices.toString("utf8")) as {
    communityId: string; controller: string; songEngagement?: unknown;
  };
  assert.equal(chosen.schema, "pirate.web2-host-setup/1");
  assert.equal(chosen.hostnameMode, "hns-primary");
  assert.equal(chosen.ensName, "site.eth");
  const everything = chosen.features.length > 1;
  assert.deepEqual(chosen.features, everything ? everyFeature : ["live"]);
  assert.equal("https://" + chosen.hostname, origin);
  assert.equal(chosen.serverIpv4, ingress.phone.ipv4);
  assert.equal(selectedServices.communityId, communityId);
  assert.equal(selectedServices.controller, cfg.wizard.controller);
  assert.deepEqual(selectedServices.songEngagement, { requested: true, veryAppId: "offline-song" });
  // Preseeded host identity boundary: public/identities.json is written by the fixture
  // (bypassing Setup.identities()), then read and checked by composeHost into provision.json
  // and the paired private Live artifacts. Comparing chosen.communityKey confirms fixture
  // alignment across supplied choices and preseeded identities rather than propagation from choices.
  const preseededIdentities: HostIdentities = JSON.parse(await readFile(identitiesPath, "utf8"));
  assert.equal(preseededIdentities.hostname, chosen.hostname);
  assert.equal(preseededIdentities.communityKey, preassignedCommunityKey);
  assert.equal(preseededIdentities.communityId, communityId);
  assert.equal(preseededIdentities.addresses.publisher, body.publisherCustody?.publisher);
  assert.equal(chosen.communityKey, preseededIdentities.communityKey);
  const hostDir = dirname(provision);
  const composeReceipt = JSON.parse(await readFile(join(hostDir, "receipt.json"), "utf8")) as {
    files: Record<string, string>;
    review: {
      installationId: string; origin: string; serverIpv4: string; features: string[];
      communityId: string; addresses: Record<string, string>; servicesSha256: string;
      provisionSha256: string; playbackSha256?: string; playbackUnitsSha256?: string;
      authorSha256?: string; authorUnitsSha256?: string;
    };
  };
  assert.equal(hash(rawProvision), composeReceipt.files["provision.json"]);
  assert.equal(composeReceipt.review.provisionSha256, composeReceipt.files["provision.json"]);
  assert.equal(composeReceipt.review.servicesSha256, chosen.services.sha256);
  assert.equal(composeReceipt.review.installationId, installationId);
  assert.equal(composeReceipt.review.origin, origin);
  assert.equal(composeReceipt.review.serverIpv4, chosen.serverIpv4);
  assert.deepEqual(composeReceipt.review.features, chosen.features);
  assert.equal(composeReceipt.review.communityId, communityId);
  assert.deepEqual(composeReceipt.review.addresses, preseededIdentities.addresses);
  const rawAppProfile = await readFile(join(hostDir, "application-profile.json"));
  assert.equal(hash(rawAppProfile), composeReceipt.files["application-profile.json"]);
  const appProfile = JSON.parse(rawAppProfile.toString("utf8")) as {
    installationId: string; origin: string; chainId: number; communityKey: string;
    communityId: string; controller: string; publisher: string;
  };
  assert.equal(appProfile.installationId, installationId);
  assert.equal(appProfile.origin, origin);
  assert.equal(appProfile.chainId, 6343);
  assert.equal(appProfile.communityKey, preassignedCommunityKey);
  assert.equal(appProfile.communityId, communityId);
  assert.equal(appProfile.controller, selectedServices.controller);
  assert.equal(appProfile.publisher, preseededIdentities.addresses.publisher);
  for (const [name, field] of [
    ["private-live.json", "playbackSha256"],
    ["private-live-units.json", "playbackUnitsSha256"],
    ["private-author.json", "authorSha256"],
    ["private-author-units.json", "authorUnitsSha256"],
  ] as const) {
    const raw = await readFile(join(hostDir, name));
    assert(composeReceipt.files[name] && hash(raw) === composeReceipt.files[name]);
    assert.equal(composeReceipt.review[field], composeReceipt.files[name]);
  }
  const privateAuthor = JSON.parse(await readFile(join(hostDir, "private-author.json"), "utf8")) as {
    installationId: string; identities: HostIdentities; policy: { preassignedCommunityKey?: string };
  };
  assert.equal(privateAuthor.installationId, installationId);
  assert.deepEqual(privateAuthor.identities, preseededIdentities);
  assert.equal(privateAuthor.policy.preassignedCommunityKey, preassignedCommunityKey);
  const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, installationId,
    trust, canonicalOrigin: origin, expectedSha256: body.ensMirrorAdmissionSha256 });
  assert(admission && admission.receipt.schema === "pirate.member-offline-check/1");
  assert.equal(admission.ensConfig.ens, chosen.ensName);
  const { receipt } = admission;
  assert.equal(receipt.expectedCommunityId, communityId);
  assert.equal(receipt.sourceCommit, cfg.bootstrapBody.sourceHead);
  assert.deepEqual(receipt.member.phone, ingress.phone);
  assert.deepEqual(ingress.phone.origins, ["https://site.eth", pageOrigin]);
  assert.equal("https://" + ingress.phone.ipv4, service);
  await requirePhoneKey(ingress.dataDirectory, ingress.phone.publicKey);

  // Only the disposable fixture issuer attests the composed policy. The
  // Wizard rechecks the installed admission, root and CAR before pinning.
  const signedPolicy = signRecord({ ...body, issuedAt, expiresAt }, trust,
    await readFile(join(issuer, "issuer-ed25519.pkcs8.der")));
  const ensMirror = await openProductionWeb2EnsMirror({ signedPolicy, installationId, trust, admissionFile,
    wizardDirectory: cfg.directories.wizardDirectory, lease: f.lease,
    canonicalIngress: { port: ingress.httpsPort, caFile: cfg.tls.canonicalIngressCaFile } });
  assert(ensMirror?.readMemberPage);
  const setup = await hostedOriginFixture(t);
  const primaryChoice = { hostnameMode: "hns-primary" as const, hostname: new URL(origin).hostname };
  const publisher = web2Publisher.address.toLowerCase() as `0x${string}`;
  const controller = web2Controller.address.toLowerCase() as `0x${string}`;
  assert.equal(cfg.wizard.controller, controller);
  assert.equal(body.publisherCustody?.publisher, publisher);
  const inputs = { hostInstallationId: installationId, hostedOrigin: undefined, primaryChoice,
    preassignedCommunityKey, primaryIngress: ingress, ensMirror,
    publisherProof: { ...setup.inputs.publisherProof!, selected: async () => ({
      address: publisher, custodyBindingDigest: ("0x" + "3".repeat(64)) as `0x${string}`,
    }) },
    checkCommunityUnregistered: async (id: string) => { assert.equal(id, communityId); } };
  await assert.rejects(setup.open({ ...inputs, primaryIngress: { ...ingress,
    phone: { ...ingress.phone, origins: [pageOrigin] } } }), /named_member_page_required/);
  assert.equal(setup.pins.length, 0);
  const wizard = await setup.open(inputs);
  const saved = await wizard.send("identity-save", { revision: wizard.snapshot().revision, name: "Studio" });
  await wizard.send("prepare", { revision: saved.revision, ...roles, publisher, controller, ...primaryChoice });
  assert.deepEqual([setup.pins.length, setup.preparations.length, setup.attempts.length], [1, 1, 0]);
  await wizard.settled();
  const config: Web2CommunityConfig = JSON.parse(JSON.parse(setup.pins[0])[2]);
  const preparation = JSON.parse(setup.preparations[0]);
  assert.deepEqual(config, preparation.config);
  assert.equal(config.configurationRevision, 1);
  assert.equal(config.communityKey, preassignedCommunityKey);
  assert.equal(config.communityId, communityId);
  assert.deepEqual(config.app, { label: "Studio", origin, memberOrigins: ingress.phone.origins });

  const profileRows = body.graph.applicationBindings.filter(row => row.name === "SONG_ENGAGEMENT_PROFILE_JSON");
  assert.equal(profileRows.length, 1);
  const profile = profileRows[0]!.text;
  assert(profile);
  assert.equal(body.privatePracticeTemplate !== undefined, everything);
  assert(body.live?.enabled === true && body.live.nodeAuthTokenFile === undefined &&
    "privateWriter" in body.live && body.live.privateWriter);
  assert.deepEqual(body.graph.secretBindings.map(row => row.name), ["COMMUNITY_PUBLISHER_PRIVATE_KEY"]);
  for (const allowed of ["https://bridge.very.org", "https://verify.very.org"])
    assert(body.graph.allowedOrigins.includes(allowed));
  for (const prizeOnly of ["https://api.drand.sh", "https://api2.drand.sh", "https://api3.drand.sh"])
    assert.equal(body.graph.allowedOrigins.includes(prizeOnly), everything);
  // The Wizard has prepared this enrollment but has dispatched no operations.
  const start = everything ? await everyStart({ ...body, issuedAt, expiresAt },
    cfg.wizard.deployment as object, config, hostedEnrollmentStatusFrom({
      schema: "pirate.hosted-enrollment-status/1", enrollmentId: (await setup.read()).prepared.enrollmentId,
      communityId: config.communityId, installationId: config.installationId,
      profile: preparation.profile, configurationUri: preparation.uri, operations: [],
    })) : undefined;
  const migrationSha256 = cfg.bootstrapBody.files["sql/0033_song_engagement.sql"];
  assert(migrationSha256);
  for (const pin of ["toolchain/node", "source/deploy/bee-writer/private-live-author.ts"])
    assert(/^[0-9a-f]{64}$/.test(cfg.bootstrapBody.files[pin] ?? ""));
  const site = join(dirname(admissionFile), "page/site");
  const release = await readFile(join(site, "app/release.json"));
  assert.equal(hash(release), receipt.releaseManifestSha256);
  const manifest = JSON.parse(release.toString());
  assert.equal(manifest.publicKey, ingress.phone.publicKey);
  assert.equal(manifest.communityId, communityId);
  assert.equal(manifest.canonicalOrigin, origin);
  assert.equal(manifest.service, service);
  for (const asset of manifest.assets)
    assert.equal(hash(await readFile(join(site, asset.path))), asset.sha256);
  return { config, installationId, generation: body.generation, profile, allowedOrigins: body.graph.allowedOrigins,
    migrationSha256, site, ingress, rootCid: receipt.rootCid, ensMirror, roots: body.graph.stateRoots,
    rewards: start?.graph.applicationBindings.find(row => row.name === "REWARDS_PROFILE_JSON")?.text };
}

// Only the remote session and verdict are inert. The provider adapter
// must decrypt the response and check this operation's actual challenge.
function bridge(app: App, communityId: string, profile: string, allowedOrigins: readonly string[], rewards?: string) {
  const scope = songEngagementScope(communityId), appId = "offline-song";
  assert.deepEqual(JSON.parse(profile), { schema: "pirate.song-engagement/1", purpose: "song-engagement",
    requested: true, communityId, appId, scope, rewardsAppId: rewards ? appId : null,
    rewardsScope: rewards ? rewardProgramScope(web2RewardProfile(rewards).programId).externalNullifier : null });
  Object.assign(app.env, { SONG_ENGAGEMENT_PROFILE_JSON: profile, ...(rewards && { REWARDS_PROFILE_JSON: rewards }) });
  let envelope: unknown, response: unknown, opens = 0, verifies = 0;
  let state = { current: true, revocations: true, restore: true };
  let previous: App["env"]["SONG_ENGAGEMENT_VERY"];
  const fetcher: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    assert(allowedOrigins.includes(target.origin), "unexpected egress origin: " + target.origin);
    assert.equal(init?.redirect, "manual");
    if (init?.method === "POST" && target.href === "https://bridge.very.org/api/v1/sessions") {
      opens++;
      envelope = JSON.parse(String(init.body));
      return Response.json({ sessionId: "offline-song" });
    }
    if (init?.method === "GET" && target.href === "https://bridge.very.org/api/v1/session/offline-song")
      return Response.json(response ? { status: "completed", response } : { status: "pending" });
    assert.equal(init?.method, "POST");
    assert.equal(target.href, "https://verify.very.org/api/v1/verify");
    verifies++;
    return Response.json({ status: "valid" });
  };
  return {
    scope,
    appId,
    fetcher,
    admit() {
      const database = app.db;
      const flags = { current: true, revocations: true, restore: true };
      state = flags;
      const binding = { communityId, scope, appId, purpose: "song-engagement" as const, fetcher,
        enabled: () => true, membership: { database, current: () => app.db === database && flags.current },
        registration: { revocationsCurrent: () => flags.revocations, restoreClear: () => flags.restore } };
      previous = binding;
      app.env.SONG_ENGAGEMENT_VERY = binding;
    },
    reusePrevious() {
      assert(previous);
      app.env.SONG_ENGAGEMENT_VERY = previous;
    },
    setGuard(guard: "current" | "revocations" | "restore", value: boolean) {
      state[guard] = value;
    },
    answer(launch: string) {
      assert.equal(opens, 1);
      const url = new URL(launch);
      assert.equal(url.searchParams.get("sessionId"), "offline-song");
      const key = Buffer.from(url.searchParams.get("key")!, "base64");
      const message = JSON.parse(decrypt(envelope, key));
      assert.equal(message.appId, appId);
      const { options } = JSON.parse(message.idpQuery);
      assert.equal(options.externalNullifier, scope);
      const proof = JSON.parse(proofFixture(scope, options.pseudonym));
      proof.publicSignals[5] = options.expiredAtLowerBound;
      response = encrypt(JSON.stringify(proof), key);
    },
    checked() { assert.deepEqual([opens, verifies], [1, 1]); },
  };
}

async function counts(db: D1Database, expected: number) {
  assert.deepEqual(await db.prepare(`SELECT (SELECT count(*) FROM song_commands) receipts,
    (SELECT count(*) FROM song_votes) votes, (SELECT count(*) FROM song_memberships) members`).first(),
    { receipts: expected, votes: expected, members: expected });
}

async function stored(app: App, receipt: Receipt) {
  await counts(app.db, 1);
  const row = await app.db.prepare(`SELECT c.attempt, c.payload_hash FROM song_commands c
    JOIN song_memberships m ON m.request_id=c.request_id AND m.attempt=c.attempt AND m.active=1
    JOIN song_votes v ON v.account_id=m.account_id AND v.community_id=m.community_id
    JOIN community_accounts a ON a.account_id=m.account_id
    WHERE c.request_id=? AND c.target_id=? AND v.post_id=c.target_id AND v.target_id=c.target_id
    AND v.community_id=? AND v.version=1 AND v.choice=1 AND a.author_id=?`)
    .bind(receipt.requestId, receipt.targetId, app.configuration().communityId, receipt.authorId).first();
  assert(row);
  return row;
}

export async function installedVote(t: TestContext, provision: string, issuer: string,
  choices: string, identities: string) {
  const f = await ingressFixture();
  let runtime: Miniflare | undefined;
  try {
    const { config, installationId, generation, profile, allowedOrigins, migrationSha256, site, ingress, rootCid,
      ensMirror, roots, rewards } = await register(t, f, provision, issuer, choices, identities);
    assert(roots.database && roots.objects);
    const open = () => new Miniflare({
      modules: true, script: "export default {fetch(){throw Error('unused')}}", compatibilityDate: "2026-08-06",
      d1Databases: ["DB"], d1Persist: roots.database, r2Buckets: ["MEDIA"], r2Persist: roots.objects,
    });
    runtime = open();
    const { communityId, communityKey, app: { origin, memberOrigins, label } } = config;
    assert(memberOrigins);
    const song = await web2FirstSongFixture({ origin, memberOrigins, runtime, http: true,
      authorizationVersion: 2, matchAudio: true, evidenceDirectory: f.root,
      member: { communityKey, installationId: config.installationId, hostInstallationId: installationId, label } });
    try {
      const app = song.application;
      const identity = (current: Web2CommunityConfig, revision: number) => {
        assert.equal(current.configurationRevision, revision);
        assert.equal(current.chainId, 6343);
        assert.equal(current.communityId, communityId);
        assert.equal(current.communityKey, communityKey);
        assert.equal(current.installationId, config.installationId);
        assert.equal(current.controller, config.controller);
        assert.equal(current.publisher, config.publisher);
        assert.deepEqual(current.app, config.app);
      };
      identity(song.chain.original.plan.config, 1);
      identity(await app.liveConfiguration(), 2);
      const first = await song.publish(await song.login());
      const { post } = await song.assertPublicSong(first);
      const postId = post.manifest.postId;
      const sql = await readFile("apps/community-wizard/infra/migrations/0033_song_engagement.sql", "utf8");
      assert.equal(hash(sql), migrationSha256);
      await app.db.batch(sql.split(";").map(s => s.trim()).filter(Boolean).map(s => app.db.prepare(s)));
      await app.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')")
        .bind("communityReturn:songComments:" + communityId + ":" + postId).run();
      const verifier = bridge(app, communityId, profile, allowedOrigins, rewards);
      const anonymous = () => app.fetch("/api/public/posts/" + postId + "/engagement?view=vote");
      const unavailable = async () => {
        const result = await anonymous();
        assert.equal(result.status, 200);
        assert(!("participation" in (await result.json() as object)));
      };
      const ready = async () => {
        const result = await anonymous();
        assert.equal(result.status, 200);
        assert.equal((await result.json() as { participation?: boolean }).participation, true);
      };
      await unavailable();
      verifier.admit();
      await ready();
      mountMemberRequests(f, song);
      // Preserve the composed primary, both origins and the original phone
      // directory. Only the loopback upstream and Caddy use the test layout.
      await mkdir(ingress.dataDirectory, { recursive: true, mode: 0o700 });
      const proxy = publicIngressFrom({ ...f.ingress, origin, tls: ingress.tls, phone: ingress.phone,
        dataDirectory: ingress.dataDirectory, httpPort: ingress.httpPort, httpsPort: ingress.httpsPort });
      const gateway = await serveMemberSite(f, communityId, proxy, site, rootCid);
      try {
        const { visitVote } = await import(new URL("../../apps/web/live-e2e/fixtures/member-vote.ts", import.meta.url).href);
        const challenges = new Set<string>();
        const phone = { pageOrigin, service, port: gateway.port, communityId, postId, address: web2Other.address,
          async sign(message: string) {
            const login = parseSiweMessage(message);
            assert.equal(login.domain, new URL(pageOrigin).hostname);
            assert.equal(login.uri, pageOrigin);
            assert.equal(login.chainId, 6343);
            assert.equal(login.address, web2Other.address);
            assert(message.includes(communityId) && message.includes(origin) && message.includes("generation 2"));
            assert(login.nonce && !challenges.has(login.nonce));
            challenges.add(login.nonce);
            return web2Other.signMessage({ message });
          },
        };
        let original: Awaited<ReturnType<typeof stored>> | undefined;
        let oldDb: D1Database | undefined;
        const receipt: Receipt = await visitVote(phone, {
          async confirm(launch: string) {
            await counts(app.db, 0);
            verifier.answer(launch);
          },
          async accepted(command: Receipt) { original = await stored(app, command); },
          async restart(command: Receipt) {
            assert(original);
            assert.deepEqual(await stored(app, command), original);
            const old = app.db;
            oldDb = old;
            await runtime!.dispose();
            await assert.rejects(async () => old.prepare("SELECT 1").first());
            runtime = open();
            await app.rebind(runtime);
            assert.notEqual(app.db, old);
            await unavailable();
            assert.deepEqual(await stored(app, command), original);
          },
        });
        assert(original && oldDb);
        await counts(app.db, 1);
        // Re-presenting the retired pre-restart registration on the reopened store stays closed.
        verifier.reusePrevious();
        await unavailable();
        for (const guard of ["current", "revocations", "restore"] as const) {
          verifier.admit();
          await ready();
          verifier.setGuard(guard, false);
          await unavailable();
          // Restoring the flag must not revive a retired registration without fresh admission.
          verifier.setGuard(guard, true);
          await unavailable();
        }
        verifier.admit();
        await ready();
        identity(await app.liveConfiguration(), 2);
        const restored = (await song.assertPublicSong(first)).post;
        assert.equal(restored.manifest.postId, postId);
        assert.equal(restored.transactionHash, post.transactionHash);
        assert.deepEqual((await ensMirror.readMemberPage!()).phone, ingress.phone);
        const again = await visitVote(phone);
        assert.equal(again.authorId, receipt.authorId);
        assert.equal(challenges.size, 2);
        assert.deepEqual(await stored(app, receipt), original);
        verifier.checked();
        // Exercise the serve-admission factory directly against the composed identity and reopened store,
        // and confirm the live application route stays inert without the fixture binding.
        const makeServe = (bootId: string, database: D1Database): SongServeAdmission => Object.freeze({
          mode: "serve", installationId, generation, bootId, database, communityId,
          purpose: "song-engagement", appId: verifier.appId, scope: verifier.scope,
          fetcher: verifier.fetcher,
          current: () => true, enabled: () => true, revocationsCurrent: () => true, restoreClear: () => true,
        });
        assert.equal(songEngagementVerifier({ ...app.env, SONG_ENGAGEMENT_PROFILE_JSON: profile },
          makeServe("1".repeat(64), app.db)), undefined);
        delete app.env.SONG_ENGAGEMENT_VERY;
        await unavailable();
        const prizes = rewards ? { REWARDS_PROFILE_JSON: rewards } : {};
        const clean = { DB: app.db, SONG_ENGAGEMENT_PROFILE_JSON: profile, ...prizes };
        // Before approval 4 the site has no prize profile, so comments that name one stay closed.
        if (rewards) assert.equal(songEngagementVerifier({ DB: app.db, SONG_ENGAGEMENT_PROFILE_JSON: profile },
          makeServe("3".repeat(64), app.db)), undefined);
        const serve = makeServe("2".repeat(64), app.db);
        const admitted = songEngagementVerifier(clean, serve);
        assert(admitted && admitted.available?.(communityId) === true);
        assert.equal(membershipStore(admitted)?.database, app.db);
        assert.equal(songEngagementVerifier({ ...clean, DB: oldDb }, serve), undefined);
        assert.equal(songEngagementVerifier(clean, serve), undefined);
        return { communityId, installationId: config.installationId, rootCid, postId, ...receipt,
          logins: challenges.size, receipts: 1, votes: 1, score: 1, voteVersion: 1 };
      } finally { await gateway.close(); }
    } finally { await song.close(); }
  } finally {
    await runtime?.dispose();
    await f.close();
    await rm(f.root, { recursive: true, force: true });
  }
}
