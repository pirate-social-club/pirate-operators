import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { Miniflare } from "miniflare";
import { PIN_JOURNAL } from "../../deploy/linux/community-copy-video.ts";
import { placeCommunityReturn } from "../../deploy/linux/community-return-files.ts";
import { settleCommunity, settlePinJournal } from "../../deploy/linux/community-return-settle.ts";
import { MediaRepository } from "../../packages/community-media/repository.ts";
import { communityQueue, communityScheduled } from "../../services/community-application.ts";
import type { PrivateMediaJob } from "../../services/community-private-dance.ts";
import { ScheduledJobs } from "../../services/scheduled-jobs.ts";
import { clipHost, clipSong } from "./published-clips.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";

// As in web2-same-name-journey, stop both stores before copying them.
// The simulated chain and external storage survive the loss of the site.
function open(data: string) {
  return new Miniflare({
    modules: true, script: "export default {fetch(){throw Error('unused')}}",
    compatibilityDate: "2026-08-06", d1Databases: ["DB"], d1Persist: join(data, "db"),
    r2Buckets: ["MEDIA"], r2Persist: join(data, "objects"),
  });
}

export async function videoSite(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "video-consent-"));
  let data = join(root, "original"), runtime = open(data);
  let close: (() => Promise<void>) | undefined;
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= runtime.dispose();
  t.after(async () => {
    // The HTTP and chain fixtures write their last records under root on close.
    try { await close?.(); }
    finally {
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  });
  const f = await web2FirstSongFixture({
    runtime, http: true, authorizationVersion: 2, nativeOriginal: true, localStorage: true,
    song: clipSong, allowsDerivatives: true, evidenceDirectory: join(root, "trace"),
    limits: { songs: 30, pinAdds: 300, pinBytes: String(1024 ** 3), recognitionRequests: 300, postFeeWei: "9000000000000000" },
  });
  close = f.close;
  const app = f.application, author = await f.login();
  f.chain.releaseSafe();
  await f.publish(author);
  const clips = await clipHost(f), { communityId } = clips.config;
  const record = (id: string) => new MediaRepository(app.db, communityId).get(id);

  async function deliver(job: PrivateMediaJob) {
    let done = false;
    await communityQueue({ messages: [{
      body: job, ack() { done = true; }, retry() { assert.fail("media delivery retried"); },
    }] } as never, app.env);
    assert.ok(done);
  }
  const process = (mediaId: string) => deliver({ kind: "community-media/1", communityId, mediaId });

  // Only the authority and media jobs are due. Discard every old transport
  // message, including receipt reminders. Only the sweep may wake a clip.
  async function sweep() {
    app.jobs.length = 0;
    const jobs = new ScheduledJobs();
    jobs.run = async (job, work) => {
      if (job === "authority" || job === "media") await work();
      return [];
    };
    await communityScheduled(app.env, undefined, jobs);
    const wakes = app.jobs.splice(0).filter((job): job is PrivateMediaJob => job.kind === "community-media/1");
    for (const job of wakes) await deliver(job);
    await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
    return wakes.map(job => job.mediaId);
  }

  async function start() {
    runtime = open(data);
    stopped = undefined;
    await app.rebind(runtime);
    app.jobs.length = 0;
  }

  async function restart() {
    await stop();
    await start();
  }

  async function copy() {
    const folder = await mkdtemp(join(root, "copy-"));
    const opened = join(folder, "opened"), state = join(folder, "state");
    const journal = join(opened, "state", PIN_JOURNAL);
    for (const dir of ["opened/keys", "opened/setup/public", "state/maintenance", "state/data",
      "state/plans", "state/wizard", "state/service", "keys", "setup/public"])
      await mkdir(join(folder, dir), { recursive: true, mode: 0o700 });
    await mkdir(dirname(journal), { recursive: true, mode: 0o700 });
    await writeFile(join(opened, "setup/public/identities.json"), "{}");
    await writeFile(join(opened, "state/wizard/web2-wizard-original.json"), JSON.stringify({
      schema: "pirate.web2-wizard-original/1", revision: 1,
      enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
    }));
    const clipsInStore = async () => (await app.db.prepare(
      "SELECT id FROM community_media WHERE account_id<>'quota_fixture' ORDER BY id",
    ).all<{ id: string }>()).results.map(row => row.id);
    const ids = await clipsInStore();
    await stop();
    // Placement takes SQLite files without their WAL. As in community-copy,
    // use the backup API so the last committed rows travel in the database.
    const snapshot = join(opened, "state/data");
    await cp(data, snapshot, { recursive: true, filter: path => !/\.sqlite(?:-wal|-shm)?$/.test(path) });
    for (const name of await readdir(data, { recursive: true })) {
      if (!name.endsWith(".sqlite")) continue;
      const db = new DatabaseSync(join(data, name), { readOnly: true });
      try {
        await backup(db, join(snapshot, name));
      } finally {
        db.close();
      }
    }
    f.pinJournal(db => db.prepare("VACUUM INTO ?").run(journal));
    await start();

    return async (options: { repeatSettle?: boolean } = {}) => {
      await stop();
      await placeCommunityReturn({ opened, state, keys: join(folder, "keys"),
        setup: join(folder, "setup"), copySha256: "a".repeat(64) });
      data = join(state, "data");
      const dbRoot = join(data, "db");
      const files = (await readdir(dbRoot, { recursive: true })).filter(name => {
        if (!name.endsWith(".sqlite")) return false;
        const db = new DatabaseSync(join(dbRoot, name), { readOnly: true });
        try {
          return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='community_media'").get();
        } finally {
          db.close();
        }
      });
      assert.equal(files.length, 1);
      const dbFile = join(dbRoot, files[0]!);
      settleCommunity(dbFile);
      if (options.repeatSettle) settleCommunity(dbFile, Date.now() + 60_000);
      const placed = join(state, PIN_JOURNAL);
      settlePinJournal(placed);
      // No purchase occurred between snapshot and loss. Rebind the fixture's
      // unchanged executor journal to the inventory and doubts from placement.
      f.pinJournal(db => {
        db.prepare("ATTACH DATABASE ? AS placed").run(placed);
        for (const table of ["pin_returned_files", "pin_returned_doubt", "pin_returned_readbacks", "pin_removals_impossible"])
          db.exec(`INSERT OR REPLACE INTO main.${table} SELECT * FROM placed.${table}`);
      });
      await f.restartLocalPinner!();
      await start();
      assert.deepEqual(await clipsInStore(), ids, "all clips survive placement before the first sweep");
    };
  }

  // Model recent storage usage only. Withdrawn uploads still count today.
  const full = () => app.db.prepare(`WITH RECURSIVE used(n) AS (
      SELECT 1 UNION ALL SELECT n+1 FROM used WHERE n<200)
    INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,body)
    SELECT 'usage-'||n,?,'quota_fixture','used-'||n,1,'withdrawn','public-feed',0,
      json_object('id','usage-'||n,'state','withdrawn','storedAt',?) FROM used`)
    .bind(communityId, Date.now()).run();
  const free = () => app.db.prepare("DELETE FROM community_media WHERE account_id='quota_fixture'").run();
  const wallet = async (balance: `0x${string}`) => {
    await f.chain.rpc("anvil_setBalance", [clips.config.publisher, balance]);
  };

  async function visible(id: string) {
    const feed = await app.fetch("/api/media/feed");
    assert.equal(feed.status, 200);
    const { items } = await feed.json() as { items: { id: string }[] };
    const playback = await app.fetch(`/api/media/${id}/playback`);
    await playback.arrayBuffer();
    return { listed: items.some(item => item.id === id), playback: playback.status };
  }
  async function effects() {
    return {
      adds: f.effects.pinAdds, broadcasts: f.effects.broadcasts,
      pins: f.pinJournal(db => db.prepare("SELECT count(*) AS n FROM funded_pins").get()!.n),
      fees: await app.db.prepare("SELECT count(*) AS n FROM spending_reservations WHERE asset='post_fee_wei'").first<number>("n"),
    };
  }
  return { app, f, author, clips, record, process, sweep, restart, copy, full, free, wallet, visible, effects };
}
