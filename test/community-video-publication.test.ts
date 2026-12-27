import assert from "node:assert/strict";
import test from "node:test";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { join } from "node:path";
import {
  decodeEventLog,
  encodeFunctionData,
  sha256,
  type Hex,
  type PublicClient,
} from "viem";
import {
  canonical,
  CommunityError,
  hashText,
} from "../packages/community/common.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { createCommunityMediaReferenceAccess } from "../services/dance-protected-host.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import { actor, fixture } from "./community-media-fixture.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { preparePin, fetchPublicIpfs } from "../packages/community/ipfs.ts";
import { danceReferenceIdForMedia } from "../services/dance-reference-selection.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  quarantined,
  validatePostForEvent,
} from "../packages/community/post-manifest.ts";
import { probeDanceSongAudio } from "../services/dance-song-projection.ts";
import {
  postsAbi,
  publicationEvent,
} from "../packages/community/post-chain.ts";

for (const returned of [false, true]) test(
  returned ? "withdrawal after return hides the video, releases its place and keeps its files" :
  "signed video pins, observed Post, verified range, expiry, hide revision and unpin",
  { timeout: 90000 },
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
    const sourceId = (await events())[0]!.args.postId;
    const secondSong = await owner.addSong(
      "Second song",
      "different-song-public-2",
    );
    assert.equal(
      (await owner.drive(secondSong.sealed.jobId)).phase,
      "published",
    );
    const songSends = posts.broadcasts();
    const snapshot = async (blockNumber = 0n): Promise<VideoHead> => {
      if (!blockNumber)
        blockNumber = (await posts.client.getBlockNumber()) - 1n;
      return {
        blockNumber,
        blockHash: (await posts.client.getBlock({ blockNumber })).hash!,
      };
    };
    const songKey = (postId: Hex) =>
      songKeyOf({
        chainId: config.chainId,
        communityId: config.communityId,
        posts: config.postsContract,
        postId,
      });
    const revisions = new Map<string, Uint8Array>();
    // Independent consumer. Only confirmed event locations, verified content and
    // contract state at the caller's snapshot are available to this resolver.
    const readSong = async (key: string, head: VideoHead, policy = config) => {
      const candidates = (await events()).filter(
        (row) =>
          row.args.kind === 0 &&
          row.blockNumber <= head.blockNumber &&
          songKey(row.args.postId) === key,
      );
      const log = candidates.sort((a, b) =>
        Number(b.args.revision - a.args.revision),
      )[0]!;
      assert.ok(log);
      const receipt = await posts.client.getTransactionReceipt({
        hash: log.transactionHash,
      });
      assert.equal(receipt.status, "success");
      assert.equal(receipt.transactionHash, log.transactionHash);
      assert.equal(receipt.blockNumber, log.blockNumber);
      assert.equal(
        receipt.blockHash,
        (await posts.client.getBlock({ blockNumber: log.blockNumber })).hash,
      );
      const matches = receipt.logs.filter(
        (x) =>
          x.logIndex === log.logIndex &&
          x.address.toLowerCase() === config.postsContract,
      );
      assert.equal(matches.length, 1);
      const source = matches[0]!;
      const event = publicationEvent(
        decodeEventLog({
          abi: postsAbi,
          eventName: "PostRevisionPublished",
          topics: source.topics,
          data: source.data,
        }).args,
        posts.profile,
      );
      assert.equal(event.communityId, config.communityId);
      assert.equal(songKey(event.postId), key);
      const current = await posts.client.readContract({
        abi: postsAbi,
        address: config.postsContract,
        functionName: "getPost",
        args: [config.communityId, event.postId],
        blockNumber: head.blockNumber,
      });
      assert.deepEqual(
        publicationEvent(
          { ...current, communityId: config.communityId, postId: event.postId },
          posts.profile,
        ),
        event,
      );
      if (quarantined(event, receipt.blockNumber, [config], policy))
        throw new CommunityError("dance_song_not_found", 404);
      const { bytes } = await fetchPublicIpfs(
        event.manifestURI,
        event.manifestSha256,
        1 << 20,
        async (request) => {
          const saved = revisions.get(new URL(request.url).pathname.slice(6));
          return saved
            ? new Response(Uint8Array.from(saved))
            : owner.ports.release.ipfs(request);
        },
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
      assert.equal(
        (await posts.client.getBlock({ blockNumber: head.blockNumber })).hash,
        head.blockHash,
      );
      return {
        post,
        facts: {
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
        },
      };
    };
    const initial = await snapshot();
    const { post: original, facts: sourceSong } = await readSong(
      songKey(sourceId),
      initial,
    );
    const otherId = (await events()).find(
      (row) => row.args.kind === 0 && row.args.postId !== sourceId,
    )!.args.postId;
    assert.equal(
      (await readSong(songKey(otherId), initial)).facts.title,
      "Second song",
    );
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
        return filebasePinLs(url, objects.keys());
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
    const wakes: (number | undefined)[] = [];
    const { enqueue } = f.service.ports;
    f.service.ports.enqueue = async (id, delaySeconds) => {
      wakes.push(delaySeconds);
      await enqueue(id, delaySeconds);
    };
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
    const report = async () => (await f.service.status(record.id, actor)).steps!;
    const saving = await report();
    assert.deepEqual(saving.map(({ key, state }) => [key, state]), [
      ["converting", "done"], ["saving", "current"], ["publishing", "todo"],
    ]);
    assert.ok(saving[1]!.startedAt);
    // The reply to the first pin was lost. A quick look is asked for, and it
    // finds that pin instead of adding the file again.
    assert.equal(wakes.at(-1), 2);
    assert.equal((await f.service.feed()).items.length, 1);
    await f.service.process(record.id);
    assert.equal(adds, 2);
    assert.equal(posts.broadcasts() - songSends, 1);
    assert.equal(
      (await f.service.status(record.id, actor)).state,
      "processing",
    );
    const publishing = await report();
    assert.deepEqual(publishing.map(step => step.state), ["done", "done", "current"]);
    assert.ok(publishing[2]!.startedAt);
    // The first look came right after the send. Four more are asked for, then
    // the sweep decides, and none of them sends another transaction.
    wakes.splice(0, wakes.length - 1);
    assert.deepEqual(wakes, [2]);
    for (let look = 0; look < 5; look++) await f.service.process(record.id);
    assert.deepEqual(wakes, [2, 3, 5, 10]);
    assert.equal(posts.broadcasts() - songSends, 1);
    posts.mine();
    await f.service.process(record.id);
    assert.equal(posts.broadcasts() - songSends, 1);

    const done = await report();
    assert.deepEqual(done.map(step => step.state), ["done", "done", "done"]);
    assert.deepEqual(done.map(step => step.startedAt), publishing.map(step => step.startedAt));

    const { goldskyVideo, readVideoRevisions, matchVideoRoutine } =
      await import("../packages/community-media/video-post.ts");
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
    const revoked: typeof config = {
      ...config,
      configurationRevision: config.configurationRevision + 1,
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
        {
          ...f.service.ports.video.reads,
          configurationHistory: async () => [config, revoked],
        },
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
    const [shown] = (await f.service.feed()).items;
    assert.equal(shown?.id, record.id);
    // The public author id a song's manifest carries, and nothing of the account.
    assert.equal(shown?.authorId, event.authorId);
    assert.ok(!JSON.stringify(shown).includes(actor.accountId));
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
    if (returned) {
      await pins.close();
      const at = (path: string) => join(host.root, path);
      const opened = at("opened");
      for (const dir of ["state/maintenance", "state/data", "state/plans", "state/wizard", "state/service",
        "keys", "setup/public", "opened/keys", "opened/setup/public", "opened/state/wizard"])
        await mkdir(at(dir), { recursive: true, mode: 0o700 });
      await mkdir(at("opened/state/wizard/community-pin-journal"), { mode: 0o700 });
      await copyFile(at("pins/community-pin-journal/pin-journal.sqlite"), at("opened/state/wizard/community-pin-journal/pin-journal.sqlite"));
      await writeFile(at("opened/setup/public/identities.json"), "{}");
      await writeFile(at("opened/state/wizard/web2-wizard-original.json"), JSON.stringify({
        schema: "pirate.web2-wizard-original/1", revision: 1, phase: "running",
        enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
      }));
      await placeCommunityReturn({ opened, copySha256: "a".repeat(64), state: at("state"), keys: at("keys"), setup: at("setup") });
      const resumed = await openCommunityPinExecutor({ stateRoot: at("state/wizard"), lease: host.lease, vault, installationId, send });
      t.after(() => resumed.close());
      f.service.ports.video.pin = req => resumed.video(req, config, owner.grant, async () => {});
      await f.service.withdraw(record.id, actor);
      posts.mine();
      await f.service.recover();
      const finished = await f.repository.get(record.id);
      assert.equal(finished.erasePending, false);
      assert.equal(finished.videoPost?.removed, undefined);
      assert.equal(Reflect.get(finished.videoPost!, "kept"), "community_return");
      assert.equal((await play())?.status, 410);
      assert.equal((await f.service.feed()).items.length, 0);
      assert(objects.has(manifest.video.uri.slice(7)) && objects.has(event.manifestURI.slice(7)));
      // Local late-object sweeps may still advance the row revision.
      const again = t.mock.method(f.service.ports.video, "pin");
      await f.service.recover();
      assert.equal(again.mock.callCount(), 0);
      assert.equal((await f.repository.get(record.id)).erasePending, false);
      return;
    }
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
    const rebuild = async (pin: VideoHead, policy = config) => {
      const reads = {
        profile: posts.profile,
        client: posts.client,
        transport: send,
        configurationHistory: async () =>
          policy === config ? [config] : [config, policy],
      };
      const stream = (await events()).filter(
        (row) => row.blockNumber <= pin.blockNumber,
      );
      const { head, results } = await readVideoRevisions(
        stream,
        policy,
        reads,
        async (key, _revision, claimed) => {
          assert.deepEqual(claimed, pin);
          return (await readSong(key, claimed, policy)).facts;
        },
        pin,
      );
      assert.deepEqual(head, pin);
      assert.equal(
        results.filter((row) => row.kind === "ignore").length,
        stream.filter((log) => log.args.kind === 0).length,
      );
      assert.ok(
        results.every(
          (row) =>
            row.kind === "ignore" ||
            row.kind === "upsert" ||
            row.kind === "hidden" ||
            (row.kind === "suppressed" &&
              ["superseded", "video_song_changed", "quarantined"].includes(
                row.reason,
              )),
        ),
      );
      const rows = results.flatMap((row) =>
        row.kind === "upsert" ? [row.video] : [],
      );
      const routines = rows.filter((row) => row.clip === "routine");
      const performances = rows.filter((row) => row.clip === "performance");
      const matches = performances.filter((row) =>
        matchVideoRoutine(row, rows),
      );
      const hides = results.filter((row) => row.kind === "hidden");
      return [
        routines.length,
        performances.length,
        matches.length,
        hides.length,
      ];
    };
    const beforeHide = await snapshot((await logs())[3]!.blockNumber);
    assert.deepEqual(await rebuild(beforeHide), [1, 1, 1, 1]);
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
    // A second local catalogue still considers this routine ready. Its
    // playback authority must come from the public revision on every lease.
    const replica = await fixture(t, sourceSong);
    await replica.repository.reserve(await f.repository.get(routine.id));
    const reference = { id: indexedRoutine!.referenceId!, revision: 1 };
    const lease = (
      client: PublicClient = posts.client,
      policy = config,
      shortSong = false,
    ) =>
      createCommunityMediaReferenceAccess({
        db: replica.db,
        origin: config.app.origin,
        song: async (key, _revision, head) => {
          assert.ok(head);
          const { facts } = await readSong(key, head, policy);
          return shortSong
            ? { ...facts, durationSamples: routine.durationSamples - 1 }
            : facts;
        },
        publicVideo: {
          reads: {
            client,
            profile: posts.profile,
            transport: send,
            configurationHistory: async () =>
              policy === config ? [config] : [config, policy],
          },
          currentConfiguration: async () => policy,
        },
      })({
        communityId: config.communityId,
        accountId: actor.accountId,
        resourceId: routine.id,
        target: {
          communityId: config.communityId,
          songKey: sourceSong.songKey,
          songRevision: 1,
          audioSha256: `0x${sourceSong.audioSha256}`,
          reference,
          offerId: null,
        },
        interval: {
          startSample: routine.startSample,
          durationSamples: routine.durationSamples,
        },
        reference: {
          ...reference,
          epoch: 1,
          segmentId: hashText("segment"),
          segmentLayoutSha256: hashText("layout"),
        },
        mediaEpoch: 1,
      });
    const unavailable = (error: unknown) =>
      error instanceof CommunityError &&
      error.status === 410 &&
      error.code === "dance_public_reference_unavailable";
    const temporary = (error: unknown) =>
      error instanceof CommunityError && error.status === 503;
    const granted = await lease();
    assert.ok(granted.url.endsWith(routine.id + "/playback"));
    const fenceHolds = async () =>
      (
        await replica.db
          .prepare(`SELECT ${granted.fence.sql} AS ok`)
          .bind(...granted.fence.values)
          .first<{ ok: number }>()
      )?.ok;
    assert.equal(await fenceHolds(), 1);
    // Toggling renditionTrimmed does not break an in-flight Dance reference fence.
    await replica.repository.noteTrimmed(await replica.repository.get(routine.id));
    assert.equal(await fenceHolds(), 1);
    assert.equal(
      await replica.repository.noteRestored(
        await replica.repository.get(routine.id),
        Date.now(),
      ),
      true,
    );
    assert.equal(await fenceHolds(), 1);
    // Nobody can choose the routine of a blocked member, whose video is hidden.
    const blocked = blockKey((await replica.repository.get(routine.id)).accountId);
    await replica.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(blocked).run();
    await assert.rejects(lease(), unavailable);
    await replica.db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blocked).run();
    assert.ok((await lease()).url.endsWith(routine.id + "/playback"));
    const lagging = {
      ...posts.client,
      getBlockNumber: async () => (await logs())[2]!.blockNumber,
    } as PublicClient;
    await assert.rejects(lease(lagging), temporary);
    const confirmedHead = (await snapshot()).blockNumber;
    const reorganizing = {
      ...posts.client,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
        const block = await posts.client.getBlock({ blockNumber });
        return blockNumber === confirmedHead && ++observations > 1
          ? { ...block, hash: hashText("changed-head") }
          : block;
      },
    } as PublicClient;
    let observations = 0;
    await assert.rejects(lease(reorganizing), temporary);
    await assert.rejects(lease(posts.client, revoked), unavailable);
    await assert.rejects(lease(posts.client, config, true), unavailable);
    assert.ok((await lease()).expiresAt > Date.now());
    denyUnpin = true;
    await f.service.withdraw(routine.id, actor);
    assert.equal(await f.media.head(routine.renditionKey!), null);
    posts.mine();
    assert.deepEqual(await rebuild(await snapshot()), [0, 1, 0, 2]);
    assert.equal((await f.repository.get(routine.id)).erasePending, true);
    assert.equal((await replica.repository.get(routine.id)).state, "ready");
    await assert.rejects(lease(), unavailable);
    // Replay the historical view while the public content is still present.
    assert.deepEqual(await rebuild(beforeHide), [1, 1, 1, 1]);
    denyUnpin = false;
    await f.service.recover();
    assert.equal((await f.repository.get(routine.id)).erasePending, false);
    assert.deepEqual(await rebuild(await snapshot()), [0, 1, 0, 2]);
    assert.equal(objects.has(manifest.video.uri.slice(7)), true);

    // The offline fixture mines a later revision. The old snapshot and the
    // unrelated Song must remain stable. No live RPC or wallet participates.
    const beforeEdit = await snapshot((await logs()).at(-1)!.blockNumber);
    const update = new TextEncoder().encode(
      canonical({ ...original, revision: 2, title: "Updated source" }),
    );
    const updated = await preparePin(update, "application/json");
    revisions.set(updated.uri.slice(7), update);
    const raw = await posting.publisher.signTransaction({
      type: "legacy",
      chainId: 6343,
      nonce: await posts.client.getTransactionCount({
        address: posting.publisher.address,
        blockTag: "latest",
      }),
      gas: 300000n,
      gasPrice: 1000000n,
      to: config.postsContract,
      value: 0n,
      data: encodeFunctionData({
        abi: postsAbi,
        functionName: "publishRevision",
        args: [
          config.communityId,
          original.postId,
          1n,
          BigInt(config.configurationRevision),
          original.authorId,
          0,
          updated.sha256,
          updated.uri,
        ],
      }),
    });
    await posts.client.sendRawTransaction({ serializedTransaction: raw });
    posts.mine();
    const edited = await snapshot();
    assert.equal(
      (await readSong(sourceSong.songKey, edited)).facts.songRevision,
      2,
    );
    assert.equal(
      (await readSong(songKey(otherId), edited)).facts.songRevision,
      1,
    );
    assert.deepEqual(await rebuild(edited), [0, 0, 0, 2]);
    assert.deepEqual(await rebuild(beforeEdit), [0, 1, 0, 2]);
    await assert.rejects(
      readSong(sourceSong.songKey, edited, revoked),
      /dance_song_not_found/,
    );
    assert.deepEqual(await rebuild(edited, revoked), [0, 0, 0, 0]);

    // A later Directory rule affects just the edited Song. Both older hide
    // events must still authenticate and the unrelated Song stays visible.
    const cutoff: typeof config = {
      ...revoked,
      publisherRevocations: [
        {
          publisher: config.publisher,
          postsContract: config.postsContract,
          fromBlock: (await events()).at(-1)!.blockNumber.toString(),
        },
      ],
    };
    await assert.rejects(
      readSong(sourceSong.songKey, edited, cutoff),
      /dance_song_not_found/,
    );
    assert.equal(
      (await readSong(songKey(otherId), edited, cutoff)).facts.songRevision,
      1,
    );
    assert.deepEqual(await rebuild(edited, cutoff), [0, 0, 0, 2]);

    // Expiry wins the final authorization check for the released performance.
    // Local access and both public pins must close while the hide is pending.
    const performance = await f.repository.get(id);
    const journal = performance.videoPost!;
    const purchases = adds;
    const broadcasts = posts.broadcasts();
    let checks = 0;
    f.service.ports.video.pin = (req) =>
      pins.video(req, config, owner.grant, async () => {
        if (++checks === 2)
          throw new CommunityError("community_pin_grant_inactive", 403);
      });
    await f.service.withdraw(id, actor);
    assert.equal(checks, 2);
    assert.equal((await f.repository.get(id)).erasePending, true);
    assert.equal(
      (await f.http("/api/media/" + id + "/playback", null))?.status,
      410,
    );
    assert.equal(objects.has(journal.video.uri.slice(7)), false);
    assert.equal(objects.has(journal.manifest.uri.slice(7)), false);
    const start = owner.grant.expiresAt;
    t.mock.timers.enable({ apis: ["Date"], now: start * 1000 });
    await f.service.recover();
    assert.equal(adds, purchases);
    assert.equal(posts.broadcasts(), broadcasts);
    const next = { ...owner.grant, validFrom: start, expiresAt: start + 3600 };
    next.sha256 = ownerGrantDigest(next);
    const renewed = validateOwnerGrant(next);
    f.service.ports.video.pin = (req) =>
      pins.video(req, config, renewed, async () => {});
    f.service.ports.video.posting = () => ({
      ...posting,
      bounds: { ...posting.bounds, expiresAt: renewed.expiresAt },
      ownerGrant: renewed,
    });
    await f.service.recover();
    assert.equal(adds, purchases + 1);
    assert.equal(posts.broadcasts(), broadcasts + 1);
    posts.mine();
    await f.service.recover();
    await f.service.recover();
    assert.equal((await f.repository.get(id)).erasePending, false);
    assert.equal(adds, purchases + 1);
    assert.equal(posts.broadcasts(), broadcasts + 1);
    const finalEvent = (await logs()).at(-1)!.args;
    assert.equal(finalEvent.postId, journal.postId);
    assert.equal(finalEvent.revision, 2n);
    assert.equal(
      JSON.parse(
        new TextDecoder().decode(objects.get(finalEvent.manifestURI.slice(7))),
      ).visibility,
      "hidden",
    );
  },
);

test("retrying a failed video conversion resets the converting step start time", async (t) => {
  const f = await fixture(t, {
    publication: {
      postId: ("0x" + "1".repeat(64)) as Hex,
      manifestSha256: "b".repeat(64),
    },
  });
  f.allowPublic();
  f.service.ports.video = { publishingAvailable: () => true } as never;
  f.ports.processor = {
    async render() {
      throw new Error("conversion failed");
    },
  };
  const sealedAt = f.now();
  const { id } = await f.reserve({
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: "pirate.public-video/1",
  });
  await f.service.upload(id, actor, f.source);
  const initial = await f.service.status(id, actor);
  assert.equal(initial.steps?.[0]?.key, "converting");
  assert.equal(initial.steps?.[0]?.startedAt, sealedAt);

  await f.service.process(id).catch(() => {});
  const failed = await f.service.status(id, actor);
  assert.equal(failed.state, "failed");
  assert.equal(failed.canRetry, true);

  const retryAt = sealedAt + 20_000;
  f.setNow(retryAt);
  const retried = await f.service.retry(id, actor);
  assert.equal(retried.state, "queued");
  assert.deepEqual(retried.steps?.[0], {
    key: "converting",
    state: "current",
    startedAt: retryAt,
  });
});
