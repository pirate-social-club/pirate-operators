import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { Miniflare } from "miniflare";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { filesLostGuard } from "../../packages/community/lost-files.ts";
import { directoryV3Abi } from "../../packages/community/web2-directory.ts";
import { songChangeApi } from "../../services/song-changes.ts";
import { readAcceptedPublication, type AcceptedChange, type AcceptedTip } from "../../services/trivia-publication-order.ts";
import { web2Other } from "./web2-first-song-chain.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";

export async function orderFixture(t: TestContext, mode: "artist" | "empty" | "legacy") {
  const root = mkdtempSync(join(tmpdir(), "trivia-order-"));
  const d1Persist = join(root, "application");
  const runtime = new Miniflare({
    modules: true, script: "export default {fetch(){throw Error('unused')}}",
    compatibilityDate: "2026-08-06", d1Databases: ["DB"], d1Persist, r2Buckets: ["MEDIA"],
  });
  let reader: DatabaseSync | undefined;
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    reader?.close();
    try { await close?.(); }
    finally { await runtime.dispose(); rmSync(root, { recursive: true, force: true }); }
  });
  const app = await web2FirstSongFixture({
    runtime, http: true, authorizationVersion: 2, evidenceDirectory: join(root, "evidence"),
  });
  close = app.close;
  const { db, deployment, configuration } = app.application;
  const issued = configuration(), community = issued.communityId, origin = deployment.origin;
  const owner = await app.login(), member = await app.login("other");
  const controller = owner.session.mossAddress.toLowerCase() === issued.controller.toLowerCase()
    ? owner : await app.login("controller");
  // The shipped migration, on the database that the catalog rebuild has already changed.
  const install = async () => {
    await db.prepare(readFileSync("apps/community-wizard/infra/migrations/0034_song_publication_order.sql", "utf8")).run();
  };
  if (mode !== "legacy") await install();
  const headers = { "content-type": "application/json" };
  const artist = mode === "empty" ? null : "Harbor Lights";
  const published = await app.publish(owner, {
    async beforeSeal(id) {
      if (!artist) return;
      const saved = await owner.write("/api/uploads/" + id + "/artist", "PUT", JSON.stringify({ artist }), headers);
      assert.equal(saved.status, 200, await saved.clone().text());
    },
  });
  const { post, receipt } = await app.assertPublicSong(published);
  const id = post.manifest.postId, key = "publicSong:" + community + ":" + id;
  const at = Date.now();

  // Only this fixture's newly created file is opened. The live application's
  // D1 storage is not accessible through the private host.
  const files = readdirSync(d1Persist, { recursive: true, encoding: "utf8" })
    .filter((name): name is string => typeof name === "string" && name.endsWith(".sqlite"))
    .filter(name => {
      const probe = new DatabaseSync(join(d1Persist, name), { readOnly: true });
      try { return !!probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_submissions'").get(); }
      finally { probe.close(); }
    });
  assert.equal(files.length, 1);
  function reopen() {
    reader?.close();
    reader = new DatabaseSync(join(d1Persist, files[0]!), { readOnly: true });
    reader.exec("PRAGMA busy_timeout=500");
  }
  reopen();

  // The observer sees successful commands and the public proof. It records
  // just the new event token once per acceptance, never on read or reopen.
  const changes: AcceptedChange[] = [];
  async function observe(change: Omit<AcceptedChange, "eventId">) {
    const eventId = mode === "legacy" ? "" : await db
      .prepare("SELECT event FROM song_publication_order WHERE community_id=? AND post_id=? AND ordinal=?")
      .bind(community, id, changes.length + 1).first<string>("event");
    assert.ok(eventId || mode === "legacy");
    changes.push({ ...change, eventId: eventId ?? "" });
  }
  await observe({ title: "Actual Web2 first song", artist, withdrawn: false });
  let witnessed: AcceptedTip | undefined;
  function accept(expected: number) {
    assert.equal(changes.length, expected);
    witnessed = {
      issued, current: configuration(), visible: true, id, configurationRevision: issued.configurationRevision, submission: published.submissionId,
      inputHash: published.job.input_hash, transaction: post.transactionHash, blockHash: receipt.blockHash,
      blockNumber: receipt.blockNumber.toString(), changes: changes.slice(),
    };
  }
  async function change(body: { title?: string; artist?: string }, refused = false) {
    const transferred = configuration().controller.toLowerCase() === member.session.mossAddress.toLowerCase();
    const caller = transferred !== refused ? member : controller, renaming = "title" in body;
    const result = await songChangeApi(new Request(origin + "/api/operator/songs/" + id + (renaming ? "/title" : "/withdraw"), {
      method: "POST", body: JSON.stringify(body),
      headers: { ...headers, origin, cookie: caller.cookie, "x-csrf-token": caller.session.csrf },
    }), { db, context: { communityId: community, origin }, freshConfiguration: app.application.liveConfiguration, now: () => at });
    assert.ok(result && "postId" in result && result.postId === id);
    const previous = changes.at(-1)!;
    if (previous.withdrawn) return;
    await observe({
      title: body.title?.trim() ?? previous.title,
      artist: body.artist === undefined ? previous.artist : body.artist.trim() || null,
      withdrawn: !renaming,
    });
  }
  // The Directory's own count of handovers, from one safe block that also
  // names the controller and revision of the given configuration.
  async function controllerRevision(config: CommunityConfig) {
    const { client, profile } = app.chain;
    const { number: blockNumber } = await client.getBlock({ blockTag: "safe" });
    const at = { address: profile.directory, abi: directoryV3Abi, args: [community], blockNumber } as const;
    const [row, state] = await Promise.all([
      client.readContract({ ...at, functionName: "getCommunity" }),
      client.readContract({ ...at, functionName: "getOrigin" }),
    ]);
    assert.equal(row.configuration.controller.toLowerCase(), config.controller.toLowerCase());
    assert.equal(row.configurationRevision, BigInt(config.configurationRevision));
    return state.controllerRevision;
  }
  async function retrySeal() {
    const result = await owner.write("/api/uploads/" + published.submissionId + "/seal", "POST", "{}", headers);
    assert.equal(result.status, 202, await result.clone().text());
  }
  return {
    origin, controller, member, deployment, configuration, liveConfiguration: app.application.liveConfiguration,
    signInController: () => app.login("controller"),
    reader: () => reader!,
    controllerRevision,
    transfer: () => app.chain.transferController(web2Other),
    reconfigure: () => app.chain.nextRevision(),
    revokePublisher: async () => {
      const { postsContract, publisher } = issued;
      await app.chain.nextRevision({
        publisher: web2Other.address.toLowerCase() as `0x${string}`,
        publisherRevocations: [{ postsContract, publisher, fromBlock: "0" }],
      });
    },
    id, community, db, install, change, retrySeal, accept, reopen, lost: filesLostGuard(community, id),
    tip: () => { assert.ok(witnessed); return witnessed; },
    read: (proof = witnessed, from = reader!) => readAcceptedPublication(from, proof),
    stored: () => db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(key).first<string>("value"),
    count: () => db.prepare("SELECT COUNT(*) AS n FROM song_publication_order").first<number>("n"),
  };
}
