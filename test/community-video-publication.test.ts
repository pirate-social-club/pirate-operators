import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { sha256 } from "viem";
import { actor, fixture } from "./community-media-fixture.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { preparePin, fetchPublicIpfs } from "../packages/community/ipfs.ts";
import { danceReferenceIdForMedia } from "../services/dance-reference-selection.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { validatePostForEvent } from "../packages/community/post-manifest.ts";
import { probeDanceSongAudio } from "../services/dance-song-projection.ts";
import {
  postsAbi,
  publicationEvent,
  observePublication,
} from "../packages/community/post-chain.ts";

test(
  "signed video pins, observed Post, verified range, expiry, hide revision and unpin",
  { timeout: 60000 },
  async (t) => {
    const owner = await ownerSongFixture();
    t.after(owner.dispose);
    const {
      configuration: config,
      posts,
      ports: { posting },
    } = owner;
    // Supply 48 kHz MP3 frames to the offline owner publication fixture.
    owner.managed.audio = new Uint8Array(1600 * 384);
    for (let i = 0; i < 1600; i++)
      owner.managed.audio.set([0xff, 0xfb, 0x94, 0], 384 * i);
    const { sealed } = await owner.addSong(
      "Routine source",
      "routine-song-public-1",
    );
    assert.equal((await owner.drive(sealed.jobId)).phase, "published");
    const events = () =>
      posts.client.getLogs({
        address: config.postsContract,
        event: postsAbi[3],
        fromBlock: 1n,
        toBlock: 200n,
        strict: true,
      });
    const logs = async () =>
      (await events()).filter((log) => log.args.kind === 1);
    const songSends = posts.broadcasts();
    const readSong = async () => {
      const log = (await events()).find((log) => log.args.kind === 0)!;
      const event = publicationEvent(log.args, posts.profile);
      assert.ok(
        await observePublication(
          posts.client,
          posts.profile,
          config,
          log.transactionHash,
          config.publisher,
          event,
        ),
      );
      const { bytes } = await fetchPublicIpfs(
        event.manifestURI,
        event.manifestSha256,
        1 << 20,
        owner.ports.release.ipfs,
      );
      const post = validatePostForEvent(
        JSON.parse(new TextDecoder().decode(bytes)),
        event,
        config,
      );
      const audio = post.media.find((m) => m.role === "audio")!;
      const file = await fetchPublicIpfs(
        audio.uri,
        audio.sha256,
        audio.byteLength,
        owner.ports.release.ipfs,
      );
      return {
        communityId: post.communityId,
        songRevision: post.revision,
        title: post.title,
        songKey: songKeyOf({
          chainId: 6343,
          communityId: post.communityId,
          posts: post.postsContract,
          postId: post.postId,
        }),
        audioSha256: audio.sha256.slice(2),
        durationSamples: (await probeDanceSongAudio(file.bytes)).samples,
        allowsDerivatives: post.terms?.allowsDerivatives,
        publication: {
          postId: post.postId,
          manifestSha256: event.manifestSha256,
        },
      };
    };
    const sourceSong = await readSong();
    const songPost = sourceSong.publication.postId;
    const f = await fixture(t, sourceSong);
    await f.db
      .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
      .bind(actor.accountId, owner.session.author_id, Date.now())
      .run();
    f.allowPublic();
    const legacy = await f.ready({
      purpose: "public-feed",
      publicConsent: true,
    });
    const privateTake = await f.ready({ requestId: "private_0001" });
    const objects = new Map<string, Uint8Array>();
    let denyUnpin = false,
      loseReply = true,
      adds = 0,
      corrupt = false;
    const send = async (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/v0/pin/ls")
        return Response.json({
          Keys: Object.fromEntries(
            [...objects.keys()].map((cid) => [cid, { Type: "recursive" }]),
          ),
        });
      if (url.pathname === "/api/v0/add") {
        const file = (await req.formData()).get("file") as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
        objects.set(cid, bytes);
        adds++;
        if (loseReply) {
          loseReply = false;
          throw Error("fixture lost reply");
        }
        return Response.json({ Hash: cid });
      }
      if (url.pathname === "/api/v0/pin/rm") {
        const cid = url.searchParams.get("arg")!;
        if (denyUnpin) return new Response(null, { status: 503 });
        objects.delete(cid);
        return Response.json({ Pins: [cid] });
      }
      const bytes = objects.get(url.pathname.slice(6));
      return bytes
        ? new Response(
            corrupt ? new Uint8Array(bytes.length) : Uint8Array.from(bytes),
          )
        : new Response(null, { status: 404 });
    };
    const installationId = "fixture-video";
    const host = await communityStorageHost(installationId);
    t.after(host.close);
    const vault = await openCommunityMediaVault({
      stateRoot: join(host.root, "vault"),
      lease: host.lease,
      channel: host.channel,
      keyRef: "community-media",
      keyGeneration: 1,
      installationId,
      send,
    });
    await vault.checkAndSave({
      requestId: crypto.randomUUID().replaceAll("-", ""),
      token: "simulated-offline-storage",
      baseGeneration: null,
    });
    const pins = await openCommunityPinExecutor({
      stateRoot: join(host.root, "pins"),
      lease: host.lease,
      vault,
      installationId,
      send,
    });
    t.after(() => pins.close());
    f.service.ports.video = {
      currentConfiguration: posting.currentConfiguration,
      posting: () => posting,
      reads: { client: posts.client, profile: posts.profile, transport: send },
      pin: (req) => pins.video(req, config, owner.grant, async () => {}),
    };
    const upload = {
      purpose: "public-feed" as const,
      publicConsent: true,
      requestId: "new_video",
    };
    await assert.rejects(f.reserve(upload), /media_public_consent_required/);
    f.song.allowsDerivatives = false;
    await assert.rejects(
      f.reserve({ ...upload, publicationConsent: "pirate.public-video/1" }),
      /derivative_video_blocked/,
    );
    f.song.allowsDerivatives = true;
    f.service.ports.video.publishingAvailable = () => false;
    await assert.rejects(
      f.reserve({ ...upload, publicationConsent: "pirate.public-video/1" }),
      /media_public_posting_not_permitted/,
    );
    assert.equal(posts.broadcasts(), songSends);
    f.service.ports.video.publishingAvailable = () => true;
    const processed = new TextEncoder().encode("simulated processed MP4");
    const processor = f.ports.processor!;
    f.ports.processor = {
      async render(...args) {
        const { facts } = await processor.render(...args);
        return {
          bytes: processed,
          facts: {
            ...facts,
            sha256: sha256(processed).slice(2),
            bytes: processed.length,
          },
        };
      },
    };
    const record = await f.ready({
      ...upload,
      publicationConsent: "pirate.public-video/1",
    });
    assert.equal(adds, 1);
    assert.equal((await f.service.feed()).items.length, 1);
    await f.service.process(record.id);
    assert.equal(adds, 2);
    assert.equal(posts.broadcasts() - songSends, 1);
    assert.equal(
      (await f.service.status(record.id, actor)).state,
      "processing",
    );
    posts.mine();
    await f.service.process(record.id);
    assert.equal(posts.broadcasts() - songSends, 1);

    const { goldskyVideo, readVideoRevisions, matchVideoRoutine } = await import(
      "../packages/community-media/video-post.ts"
    );
    const log = (await logs())[0]!;
    const event = log.args;
    const indexed = await goldskyVideo(
      log,
      config,
      f.service.ports.video.reads,
      f.service.ports.song,
    );
    assert.equal(indexed?.postId, event.postId);
    await assert.rejects(
      goldskyVideo(log, config, f.service.ports.video.reads, async () => ({
        ...f.song,
        publication: {
          ...f.song.publication!,
          manifestSha256: "0x" + "9a".repeat(32),
        },
      })),
      /video_song_changed/,
    );
    const revoked = {
      ...config,
      publisherRevocations: [
        {
          publisher: config.publisher,
          postsContract: config.postsContract,
          fromBlock: "100",
        },
      ],
    };
    assert.equal(
      await goldskyVideo(
        log,
        revoked,
        f.service.ports.video.reads,
        f.service.ports.song,
      ),
      null,
    );
    assert.equal(
      await goldskyVideo(
        { ...log, removed: true },
        config,
        f.service.ports.video.reads,
        f.service.ports.song,
      ),
      null,
    );
    assert.equal(event.kind, 1);
    assert.equal(event.authorId, owner.session.author_id);
    const json = new TextDecoder().decode(
      objects.get(event.manifestURI.slice(7)),
    );
    assert.equal(sha256(new TextEncoder().encode(json)), event.manifestSha256);
    const manifest = JSON.parse(json);
    assert.equal(manifest.song.postId, songPost);
    assert.equal(manifest.video.sha256, sha256(processed));
    assert.ok(!json.includes(f.hash) && !json.includes(actor.accountId));
    f.setNow(f.now() + 31 * 86400000);
    await f.service.recover();
    assert.equal((await f.repository.get(legacy.id)).state, "expired");
    assert.equal((await f.repository.get(privateTake.id)).state, "expired");
    assert.equal((await f.service.feed()).items[0]?.id, record.id);
    assert.equal(adds, 2);
    const ready = await f.repository.get(record.id);
    assert.equal(await f.media.head(legacy.sourceKey!), null);
    assert.equal(await f.media.head(record.sourceKey!), null);
    await f.media.delete(ready.renditionKey!);
    f.service.ports.video.posting = () => {
      throw Error("no signing authority on reads");
    };
    const play = () =>
      f.http("/api/media/" + record.id + "/playback", null, {
        headers: { range: "bytes=1-4" },
      });
    // Losing the ability to buy pins must not remove existing public reads.
    f.service.ports.video.publishingAvailable = () => false;
    assert.equal((await f.service.feed()).items[0]?.id, record.id);
    const response = await play();
    f.service.ports.video.publishingAvailable = () => true;
    assert.equal(response?.status, 206);
    assert.equal(await response?.text(), "imul");
    corrupt = true;
    assert.equal((await play())?.status, 503);
    corrupt = false;
    f.service.ports.video.posting = () => posting;
    // A competing post has pinned the same output, then loses permission
    // before dispatch. Its cleanup cannot remove the first post's media root.
    const second = await f.reserve({
      ...upload,
      requestId: "shared_video",
      publicationConsent: "pirate.public-video/1",
    });
    await f.service.upload(second.id, actor, f.source);
    const pin = f.service.ports.video.pin;
    f.service.ports.video.pin = async (req) => {
      const result = await pin(req);
      f.revokePublic();
      return result;
    };
    await f.service.process(second.id);
    f.service.ports.video.pin = pin;
    await f.service.withdraw(second.id, actor);
    f.allowPublic();
    assert.equal(posts.broadcasts() - songSends, 1);
    assert.equal((await play())?.status, 206);
    await f.service.withdraw(record.id, actor);
    assert.equal((await play())?.status, 410);
    assert.equal(objects.has(manifest.video.uri.slice(7)), false);
    assert.equal(posts.broadcasts() - songSends, 2);
    posts.mine();
    await f.service.recover();
    const hidden = (await logs())[1]!.args;
    assert.equal(hidden.postId, event.postId);
    assert.equal(hidden.revision, 2n);
    assert.equal(
      JSON.parse(
        new TextDecoder().decode(objects.get(hidden.manifestURI.slice(7))),
      ).visibility,
      "hidden",
    );
    assert.equal(objects.size, 1);
    assert.equal((await f.repository.get(record.id)).erasePending, false);
    assert.equal((await f.service.feed()).items.length, 0);

    assert.equal(
      await goldskyVideo(
        (await logs())[0]!,
        config,
        f.service.ports.video.reads,
        f.service.ports.song,
      ),
      null,
    );
    assert.equal(
      await goldskyVideo(
        (await logs())[1]!,
        config,
        f.service.ports.video.reads,
        f.service.ports.song,
      ),
      null,
    );

    // The first choreography projection can fail after the post is mined.
    let projections = 0;
    f.service.ports.onRoutineReady = async () => {
      if (++projections === 1) throw Error("interrupted projection");
    };
    const routine = await f.ready({
      ...upload,
      requestId: "new_routine",
      danceIntent: "new_choreography",
      publicationConsent: "pirate.public-video/1",
    });
    posts.mine();
    await f.service.process(routine.id);
    assert.equal(projections, 1);
    const sent = f.sends();
    await f.service.recover();
    assert.equal(f.sends(), sent + 1);
    await f.service.process(routine.id);
    assert.equal(projections, 2);
    assert.equal(posts.broadcasts() - songSends, 3);
    const indexedRoutine = await goldskyVideo(
      (await logs())[2]!,
      config,
      f.service.ports.video.reads,
      f.service.ports.song,
    );
    assert.equal(
      indexedRoutine?.referenceId,
      danceReferenceIdForMedia({
        communityId: config.communityId,
        songKey: f.song.songKey,
        resourceId: routine.id,
      }),
    );

    // Start the released copy at the same durable queue boundary exercised
    // by dance-verdict-return. No private record participates in the rebuild.
    const id = crypto.randomUUID(),
      renditionKey = f.service.prefix(id) + "released.mp4";
    await f.media.put(renditionKey, processed);
    await f.repository.reserve({
      ...routine,
      id,
      revision: 1,
      requestId: "released_copy",
      state: "publishing",
      danceIntent: undefined,
      mediaPolicyVersion: "song-clip/1",
      sourceKey: undefined,
      renditionKey,
      videoPost: undefined,
      performance: {
        referenceId: danceReferenceIdForMedia({
          communityId: config.communityId,
          songKey: f.song.songKey,
          resourceId: routine.id,
        }),
      },
    });
    await f.service.process(id);
    posts.mine();
    await f.service.process(id);
    assert.equal((await f.repository.get(id)).state, "ready");
    const rebuild = async () => {
      const song = await readSong();
      const reads = {
        profile: posts.profile,
        client: posts.client,
        transport: send,
      };
      const { head, results } = await readVideoRevisions(
        await events(), config, reads, async () => song,
      );
      assert.ok(head);
      assert.equal(results[0]?.kind, "ignore"); // Mixed Song event.
      assert.ok(results.every((row) =>
        row.kind === "ignore" || row.kind === "upsert" || row.kind === "hidden" ||
        (row.kind === "suppressed" && row.reason === "superseded"),
      ));
      const rows = results.flatMap((row) => row.kind === "upsert" ? [row.video] : []);
      const routines = rows.filter((row) => row.clip === "routine");
      const performances = rows.filter((row) => row.clip === "performance");
      const matches = performances.filter((row) => matchVideoRoutine(row, rows));
      const hides = results.filter((row) => row.kind === "hidden");
      return [routines.length, performances.length, matches.length, hides.length];
    };
    assert.deepEqual(await rebuild(), [1, 1, 1, 1]);
    const body = new TextDecoder().decode(
      objects.get((await logs())[3]!.args.manifestURI.slice(7)),
    );
    for (const forbidden of [
      actor.accountId,
      id,
      routine.id,
      owner.session.wallet,
      "submission",
      "review",
      "verdict",
    ])
      assert.ok(!body.includes(forbidden));
    denyUnpin = true;
    await f.service.withdraw(routine.id, actor);
    assert.equal(await f.media.head(routine.renditionKey!), null);
    posts.mine();
    assert.deepEqual(await rebuild(), [0, 1, 0, 2]);
    assert.equal((await f.repository.get(routine.id)).erasePending, true);
    denyUnpin = false;
    await f.service.recover();
    assert.equal((await f.repository.get(routine.id)).erasePending, false);
    assert.deepEqual(await rebuild(), [0, 1, 0, 2]);
    assert.equal(objects.has(manifest.video.uri.slice(7)), true);
  },
);
