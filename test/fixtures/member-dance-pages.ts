// Real catalogue, SQLite selections and guards. The published song proof and
// media leases are simulated. The oldest video belongs on the second page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Hex, PublicClient } from "viem";
import { canonical, hashText } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { songKeyOf } from "../../packages/protocol/records.ts";
import { createDancePrivateCatalogue, type DancePrivatePolicyV2 } from "../../services/dance-private-catalogue.ts";
import { MemorySqliteD1 } from "../dance-sqlite-fixture.ts";
import { danceCaptureV2Fixture, word } from "./dance-capture-v2.ts";

export async function memberDancePages(communityId: Hex, audioSha256 = word(26)) {
  const db = new MemorySqliteD1(), { sqlite } = db;
  try {
    sqlite.exec("CREATE TABLE setup_schema(version INTEGER)");
    for (const file of ["0002_first_song", "0015_community_media", "0022_dance_private_practice"])
      sqlite.exec(readFileSync(new URL("../../apps/community-wizard/infra/migrations/" + file + ".sql", import.meta.url), "utf8"));
    sqlite.exec(readFileSync(new URL("../../packages/dance/schema.sql", import.meta.url), "utf8"));
    const { privateCapture: base, publicityPolicyHash } = danceCaptureV2Fixture();
    const actor = { ...base.learner, bindingId: "member", authorId: word(1) };
    const posts = actor.wallet, postId = word(24), now = Date.now();
    const songKey = songKeyOf({ chainId: 6343, posts, communityId, postId });
    const config = { communityId, chainId: 6343, postsContract: posts, configurationRevision: 1,
      app: { origin: "https://community.invalid" } } as CommunityConfig;
    const text = "Perform the selected dance.";
    const policy: DancePrivatePolicyV2 = {
      version: "pirate.dance-private-policy/2", configurationRevision: 1, rulesEpoch: 0, mediaEpoch: 0,
      captureTtlMs: 300000, rulesDocument: "Practice", rubricText: base.rubricText,
      mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      consent: { version: "fixture-consent-v5", termsHash: hashText(text), publicityPolicyHash, text, admission: "admitted" },
    };
    sqlite.prepare("INSERT INTO application_identity VALUES(1,?,?)").run(communityId, config.app.origin);
    sqlite.prepare("INSERT INTO public_configurations VALUES(?,1,?,?,?,?,?,?,?)")
      .run(communityId, posts, "fixture", hashText(canonical(config)), canonical(config), "1", word(2), word(3));
    sqlite.prepare("INSERT INTO community_accounts VALUES(?,?,?)").run(actor.accountId, actor.authorId, now);
    sqlite.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)")
      .run(actor.bindingId, actor.accountId, actor.wallet, now);
    sqlite.prepare("INSERT INTO dance_host_context VALUES(?,1,?)").run(communityId, canonical(policy));
    sqlite.prepare("INSERT INTO dance_host_song_keys VALUES(?,?,?)").run(communityId, songKey, postId);
    const probe = canonical({ audioSha256, samples: base.songDurationSamples });
    sqlite.prepare("INSERT INTO dance_host_audio_probes VALUES(?,?,?,?,?)")
      .run(communityId, audioSha256, hashText(probe), base.songDurationSamples, probe);
    for (let i = 0; i < 21; i++) {
      const resourceId = "video-" + i, reference = { ...base.reference, resourceId, id: word(27 + i) };
      const selected = { version: "pirate.dance-selected-song/1", postId, songRevision: base.songRevision,
        manifestSha256: base.manifestSha256, audioSha256, songDurationSamples: base.songDurationSamples,
        probeEvidenceSha256: hashText(probe), startSample: base.startSample, durationSamples: base.durationSamples + i * 48000,
        reference, offerProgramId: null, offer: null };
      sqlite.prepare("INSERT INTO community_media VALUES(?,?,?,?,1,'ready','public-feed',?,?,'{}')")
        .run(resourceId, communityId, actor.accountId, resourceId, now + 300000, now - 20 + i);
      sqlite.prepare("INSERT INTO dance_host_selections VALUES(?,?,?,'',1,?)")
        .run(communityId, songKey, reference.id, canonical(selected));
    }
    const catalogue = createDancePrivateCatalogue({
      db: db.asD1(), config, policy,
      reads: { client: {} as PublicClient, profile: { address: posts, runtimeCodeHash: word(9), deploymentBlock: 1n } },
      keptSongs: async <T>() => ({ title: "Night crossing", fence: {
        sql: "EXISTS(SELECT 1 FROM dance_host_song_keys WHERE song_key=?)", values: [songKey],
      } } as T),
      referenceAccess: async ({ resourceId }) => ({
        url: config.app.origin + "/api/media/" + resourceId + "/playback", renewAt: now + 60000, expiresAt: now + 90000,
        fence: { sql: "EXISTS(SELECT 1 FROM community_media WHERE id=? AND state='ready')", values: [resourceId] },
      }),
    });
    const { page: first } = await catalogue.list(actor, songKey, null);
    assert.equal(first.choices.length, 20);
    assert.ok(first.cursor && first.cursor.length > 255 && first.cursor.length <= 2048);
    const { page: second } = await catalogue.list(actor, songKey, first.cursor);
    assert.equal(second.cursor, null);
    assert.deepEqual(second.choices.map(c => c.reference?.id), [base.reference.id]);
    for (const invalid of ["bad", first.cursor.replace(songKey, word(99)), first.cursor.padEnd(2049)])
      await assert.rejects(catalogue.list(actor, songKey, invalid), /dance_invalid_cursor/);
    return { songKey, first, second };
  } finally { db.close(); }
}
