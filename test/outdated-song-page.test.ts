// What the page tells an author about a song of an earlier configuration,
// from the server's own answers and not from invented ones.
//
// Ways this can fail:
// - the page refuses the server's answer, or waits for ever on a phase it does
//   not know for a saved song;
// - a song that is on the chain is called failed, or offered for a second post;
// - a refused song is not called failed, or its author cannot start again.
import assert from "node:assert/strict";
import test from "node:test";
import { captureCommunityOwner, fileHash, type CommunityHostContext } from "../apps/web/src/media/community-contracts.ts";
import { communityHttp } from "../apps/web/src/media/community-http.ts";
import { CommunitySongController, type CommunitySongDraft } from "../apps/web/src/media/community-song-controller.ts";
import { songFailureMessage, songSaved } from "../apps/web/src/media/reference/src/features/posts/song-submission/song-failure.ts";
import { CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
type Author = Awaited<ReturnType<Fixture["login"]>>;

/** The page's own controller, holding this song as sent, on the real server. */
async function page(f: Fixture, author: Author, song: { jobId: string; submissionId: string; audio: Uint8Array<ArrayBuffer> }) {
  const row = (await f.application.db
    .prepare("SELECT account_id,author_id,post_id FROM media_submissions WHERE submission_id=?")
    .bind(song.submissionId)
    .first<{ account_id: string; author_id: string; post_id: string }>())!;
  const communityId = (await (await f.application.fetch("/api/feed")).json() as { communityId: string }).communityId;
  const context: CommunityHostContext = {
    community: { id: communityId, name: "Fixture", origin: "https://fixture.invalid" },
    language: "en",
    owner: { accountId: row.account_id, authorId: row.author_id, communityId, generation: "one" },
    session: {
      authenticated: true, authorId: row.author_id, mossAddress: author.session.mossAddress, csrf: author.session.csrf,
      creator: null, pendingConnection: null, publicResults: "off", publisher: true,
    },
    capabilities: {
      schema: "pirate.community-capabilities/1", upload: true, publication: true, signIn: true,
      creatorConnection: false, policyVersion: CATALOG_OWNER_POLICY_VERSION,
    },
    feed: { schema: "pirate.community-feed/1", communityId, posts: [] },
  };
  const owner = captureCommunityOwner(() => context),
    asked: string[] = [],
    file = (name: string) => new File([song.audio], name, { type: "audio/mpeg" }),
    hash = await fileHash(file("a.mp3")),
    body: CommunitySongDraft["body"] = {
      title: "Actual Web2 first song", language: "en", lyrics: "We sail away", original: true,
      acceptedPolicy: CATALOG_OWNER_POLICY_VERSION, audioSha256: hash, audioBytes: song.audio.length,
    };
  let saved: CommunitySongDraft | null = {
    version: "pirate.community-song-draft/1", accountId: row.account_id, communityId, authorId: row.author_id,
    requestId: crypto.randomUUID(), body, bodyDigest: await fileHash(new Blob([JSON.stringify(body)])),
    files: { audio: file("a.mp3"), instrumental: file("i.mp3"), vocals: file("v.mp3") },
    hashes: { audio: hash, instrumental: hash, vocals: hash },
    submissionId: song.submissionId, postId: row.post_id, jobId: song.jobId,
    master: true, stems: { instrumental: true, vocals: true }, pending: null,
  };
  const controller = new CommunitySongController({
    owner,
    store: {
      exclusive: (work) => work(),
      load: async () => saved,
      save: async (next) => void (saved = next),
      remove: async () => void (saved = null),
    },
    http: communityHttp(owner, async (path, init) => {
      asked.push(`${init?.method ?? "GET"} ${String(path)}`);
      const headers = new Headers(init?.headers);
      headers.set("cookie", author.cookie);
      return f.application.fetch(String(path), { method: init?.method ?? "GET", headers, body: init?.body });
    }),
  });
  return { controller, asked, saved: () => saved };
}

for (const [name, phase] of [
  ["was refused", "failed"],
  ["was posted late", "uncertain"],
  ["was posted and is not in the catalogue yet", "catalog_confirm"],
] as const)
  test(`the page is right about an outdated song that ${name}`, { timeout: 240_000 }, async (t) => {
    const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
    t.after(f.close);
    t.mock.method(console, "warn", () => {});
    const { env, db } = f.application,
      author = await f.login();
    f.chain.dropNextBroadcast();
    const song = await f.publish(author, { stopWhenPostUnconfirmed: true }),
      mine = () => f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
    if (phase !== "failed") {
      const prepared = await db
        .prepare("SELECT prepared_json FROM external_operations WHERE job_id=? AND step='publication'")
        .bind(song.jobId)
        .first<string>("prepared_json");
      await f.chain.client.sendRawTransaction({ serializedTransaction: JSON.parse(prepared!).replay.signedTransaction });
      await mine();
    }
    if (phase === "catalog_confirm") {
      await author.write(`/api/jobs/${song.jobId}/resume`, "POST", "{}", { "content-type": "application/json" });
      await communityQueue({ messages: [{ body: { jobId: song.jobId }, ack() {}, retry() {} }] } as never, env);
    }
    await f.chain.nextRevision();
    const code = phase === "failed" ? "publication_configuration_outdated" : "publication_outdated_posted",
      answer = async () =>
        (await (await f.application.fetch(`/api/jobs/${song.jobId}`, { headers: { cookie: author.cookie } })).json()) as
          { phase: string; errorCode: string | null; resumable: boolean; posted?: unknown };
    for (let run = 0; run < 5 && (await answer()).errorCode !== code; run++) {
      await communityScheduled(env).catch(() => {});
      await mine();
    }
    const real = await answer();
    assert.deepEqual([real.phase, real.errorCode, real.resumable], [phase, code, false], "the case this test is about");
    assert.equal(real.posted, phase === "failed" ? undefined : true, "posted only if the chain has it");

    const { controller, asked, saved } = await page(f, author, song as never);
    const view = await controller.observe();
    assert.equal("submissionId" in view && view.submissionId, song.submissionId);
    if (phase === "failed") {
      assert.equal(view.status, "processing_failed");
      assert.equal("reasonCode" in view && view.reasonCode, code);
    } else {
      assert.equal(view.status, "processing", "saved, not failed and not uncertain");
      assert.equal("reasonCode" in view && view.reasonCode, code);
      await assert.rejects(controller.resume(), /cannot be resumed/);
    }
    // What the buttons and the form go by: Start again, or Post another song.
    assert.equal(songFailureMessage(view) !== null, phase === "failed");
    assert.equal(songSaved(view), phase !== "failed");
    // Both need the saved copy to go.
    await controller.close();
    assert.equal(saved(), null);
    assert.deepEqual(asked.filter((line) => !line.startsWith("GET ")), [], "the page sends nothing for it");
  });
