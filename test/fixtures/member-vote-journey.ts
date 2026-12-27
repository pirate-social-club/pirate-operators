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
import type { Web2HostProvisionConfig } from "../../deploy/linux/web2-host-provision.ts";
import type { Web2CommunityConfig } from "../../packages/community/web2-config-manifest.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { decrypt, encrypt } from "../../packages/rewards/very-transport.ts";
import { songEngagementScope } from "../../services/song-verification.ts";
import { proofFixture } from "../very-fixture.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { mountMemberRequests } from "./member-path-application.ts";
import { pageOrigin, serveMemberSite, service } from "./member-path-site.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Controller, web2Other, web2Publisher } from "./web2-first-song-chain.ts";
import { hostedOriginFixture, roles } from "./web2-hosted-origin.ts";

type App = Awaited<ReturnType<typeof web2FirstSongFixture>>["application"];
type Receipt = { requestId: string; targetId: string; authorId: string };

async function register(t: TestContext, f: Awaited<ReturnType<typeof ingressFixture>>,
  provision: string, issuer: string) {
  const cfg: Web2HostProvisionConfig = JSON.parse(await readFile(provision, "utf8"));
  const { installationId, trust, ensMirrorAdmissionFile: admissionFile, bindingPolicyBody: body } = cfg;
  const { origin, ingress, preassignedCommunityKey, issuedAt, expiresAt } = body;
  assert(admissionFile && body.ensMirrorAdmissionSha256 && preassignedCommunityKey && issuedAt && expiresAt);
  assert.equal(installationId, body.installationId);
  assert.equal(installationId, body.graph.installationId);
  assert.equal(ingress.origin, origin);
  assert(ingress.phone && ingress.tls.kind === "hns-primary");
  const communityId = directoryInstanceId(6343, preassignedCommunityKey);
  const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, installationId,
    trust, canonicalOrigin: origin, expectedSha256: body.ensMirrorAdmissionSha256 });
  assert(admission && admission.receipt.schema === "pirate.member-offline-check/1");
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
  assert.deepEqual(config, JSON.parse(setup.preparations[0]).config);
  assert.equal(config.configurationRevision, 1);
  assert.equal(config.communityKey, preassignedCommunityKey);
  assert.equal(config.communityId, communityId);
  assert.deepEqual(config.app, { label: "Studio", origin, memberOrigins: ingress.phone.origins });

  const profile = body.graph.applicationBindings.find(row => row.name === "SONG_ENGAGEMENT_PROFILE_JSON")?.text;
  assert(profile);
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
  return { config, installationId, profile, site, ingress, rootCid: receipt.rootCid, ensMirror, roots: body.graph.stateRoots };
}

// Only the remote session and verdict are inert. The provider adapter
// must decrypt the response and check this operation's actual challenge.
function bridge(app: App, communityId: string, profile: string) {
  const scope = songEngagementScope(communityId), appId = "offline-song";
  assert.deepEqual(JSON.parse(profile), { schema: "pirate.song-engagement/1", purpose: "song-engagement",
    requested: true, communityId, appId, scope, rewardsAppId: null, rewardsScope: null });
  Object.assign(app.env, { SONG_ENGAGEMENT_PROFILE_JSON: profile });
  let envelope: unknown, response: unknown, opens = 0, verifies = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/sessions")) {
      opens++;
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline-song" });
    }
    if (path.endsWith("/session/offline-song"))
      return Response.json(response ? { status: "completed", response } : { status: "pending" });
    assert(path.endsWith("/verify"));
    verifies++;
    return Response.json({ status: "valid" });
  };
  return {
    admit() {
      const database = app.db;
      app.env.SONG_ENGAGEMENT_VERY = { communityId, scope, appId, purpose: "song-engagement", fetcher,
        enabled: () => true, membership: { database, current: () => app.db === database },
        registration: { revocationsCurrent: () => true, restoreClear: () => true } };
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

export async function installedVote(t: TestContext, provision: string, issuer: string) {
  const f = await ingressFixture();
  let runtime: Miniflare | undefined;
  try {
    const { config, installationId, profile, site, ingress, rootCid, ensMirror, roots } = await register(t, f, provision, issuer);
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
      await app.db.batch(sql.split(";").map(s => s.trim()).filter(Boolean).map(s => app.db.prepare(s)));
      await app.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')")
        .bind("communityReturn:songComments:" + communityId + ":" + postId).run();
      const verifier = bridge(app, communityId, profile);
      const anonymous = () => app.fetch("/api/public/posts/" + postId + "/engagement?view=vote");
      const unavailable = async () => {
        const result = await anonymous();
        assert.equal(result.status, 200);
        assert(!("participation" in (await result.json() as object)));
      };
      await unavailable();
      verifier.admit();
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
            await runtime!.dispose();
            await assert.rejects(async () => old.prepare("SELECT 1").first());
            runtime = open();
            await app.rebind(runtime);
            assert.notEqual(app.db, old);
            await unavailable();
            assert.deepEqual(await stored(app, command), original);
          },
        });
        assert(original);
        await counts(app.db, 1);
        verifier.admit();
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
