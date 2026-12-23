// What the song page makes of an answer it does not know yet, as a page opened
// before an update meets it.
//
// Ways this can fail:
// - the page refuses the answer, so that every read of the song errors;
// - something unknown counts as published, failed, saved or resumable, so that
//   the saved copy is dropped or the song is sent a second time;
// - a job that has ended stops reading as ended.
import assert from "node:assert/strict";
import test from "node:test";
import {
  captureCommunityOwner,
  fileHash,
  OWNER_RELEASE_POLICY,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import { communityHttp } from "../src/media/community-http.ts";
import {
  CommunitySongController,
  type CommunitySongDraft,
} from "../src/media/community-song-controller.ts";
import {
  songFailureMessage,
  songSaved,
  songSavedOnServer,
} from "../src/media/reference/src/features/posts/song-submission/song-failure.ts";

const community = "0x" + "1".repeat(64);
const author = "0x" + "2".repeat(64);
const postId = "0x" + "3".repeat(64);
const transactionHash = "0x" + "4".repeat(64);
const account = "22222222-2222-4222-8222-222222222222";
const submissionId = "11111111-1111-4111-8111-111111111111";
const jobId = "job-unknown-answer-1";
const changed = /Job reply changed saved publication authority/;

/** What a song that is only running reads as. */
const running = { status: "processing", submissionId, phase: "publish" } as const;

type Answer = { phase: string; errorCode: string | null; resumable: boolean; postId?: string };

/** The page holding a song that was sent, before a server that answers as told. */
async function sent(answer: Answer, over: Partial<CommunitySongDraft> = {}) {
  const context: CommunityHostContext = {
    community: { id: community, name: "Fixture", origin: "https://fixture.invalid" },
    language: "en",
    owner: { accountId: account, authorId: author, communityId: community, generation: "one" },
    session: {
      authenticated: true, authorId: author, mossAddress: "moss-fixture", csrf: "csrf-fixture",
      creator: null, pendingConnection: null, publicResults: "off", publisher: true,
    },
    capabilities: {
      schema: "pirate.community-capabilities/1", upload: true, publication: true, signIn: true,
      creatorConnection: false, policyVersion: OWNER_RELEASE_POLICY,
    },
    feed: { schema: "pirate.community-feed/1", communityId: community, posts: [] },
  };
  const file = (name: string) => new File([name], `${name}.mp3`, { type: "audio/mpeg" });
  const files = { audio: file("master"), instrumental: file("instrumental"), vocals: file("vocals") };
  const hashes = {
    audio: await fileHash(files.audio),
    instrumental: await fileHash(files.instrumental),
    vocals: await fileHash(files.vocals),
  };
  const body = {
    title: "Unknown answer", language: "en", lyrics: "Fixture lyrics", original: true as const,
    acceptedPolicy: OWNER_RELEASE_POLICY, audioSha256: hashes.audio, audioBytes: files.audio.size,
  };
  let saved: CommunitySongDraft | null = {
    version: "pirate.community-song-draft/1", accountId: account, communityId: community, authorId: author,
    requestId: crypto.randomUUID(), body, bodyDigest: await fileHash(new Blob([JSON.stringify(body)])),
    files, hashes, submissionId, postId, jobId,
    master: true, stems: { instrumental: true, vocals: true }, pending: null,
    ...over,
  };
  const server = { ...answer, listed: false };
  const writes: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    const path = String(url), method = init?.method ?? "GET";
    if (method !== "GET") writes.push(`${method} ${path}`);
    else if (path === `/api/jobs/${jobId}`)
      return Response.json({
        schema: "pirate.publication-job-view/1", jobId, submissionId, postId: server.postId ?? postId,
        phase: server.phase, errorCode: server.errorCode, resumable: server.resumable,
      });
    else if (path === "/api/feed")
      return Response.json({
        schema: "pirate.community-feed/1", communityId: community,
        posts: server.listed ? [{ manifest: { postId, authorId: author }, transactionHash }] : [],
      });
    else if (path === `/api/public/posts/${postId}/proof`)
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        post: { communityId: community, postId, authorId: author }, transactionHash,
      });
    else if (path === "/api/uploads")
      return Response.json({
        uploads: [{ submissionId, postId, title: body.title, state: server.phase, jobId }],
      });
    else if (path === `/api/uploads/${submissionId}/stems`)
      return Response.json({
        stems: (["instrumental", "vocals"] as const).map((slot) => ({
          slot, state: "sealed", sha256: hashes[slot], byteLength: files[slot].size,
        })),
      });
    throw new Error(`Unexpected fixture request: ${method} ${path}`);
  };
  const owner = captureCommunityOwner(() => context);
  const controller = new CommunitySongController({
    owner,
    store: {
      exclusive: (work) => work(),
      load: async () => saved,
      save: async (next) => void (saved = next),
      remove: async () => void (saved = null),
    },
    http: communityHttp(owner, transport),
  });
  return { controller, server, writes, saved: () => saved };
}

/** Running and nothing more: no resume, no second post, the saved copy stays.
 * Every call here loads the saved record again, with the answer it now holds. */
async function onlyRuns(page: Awaited<ReturnType<typeof sent>>) {
  assert.deepEqual(await page.controller.observe(), running);
  await assert.rejects(page.controller.resume(), /cannot be resumed/);
  await assert.rejects(page.controller.close(), /has not reached a known closure point/);
  await assert.rejects(page.controller.edit(undefined), /already sent/);
  assert.deepEqual(await page.controller.post(), running);
  assert.equal(page.saved()?.jobId, jobId);
  assert.deepEqual(page.writes, []);
}

test("an unknown reason on uncertain without a resume reads as running", async () => {
  for (const errorCode of ["publication_waits_on_something_new", null])
    await onlyRuns(await sent({ phase: "uncertain", errorCode, resumable: false }));
});

test("an unknown phase reads as running, not as saved or failed, whatever comes with it", async () => {
  for (const errorCode of [
    null,
    "something_new",
    "publication_outdated_posted",
    "publication_configuration_outdated",
  ]) {
    const page = await sent({ phase: "a_phase_from_later", errorCode, resumable: false });
    await onlyRuns(page);
    const view = await page.controller.observe();
    assert.equal(songSaved(view), false);
    assert.equal(songFailureMessage(view), null);
    assert.equal(songSavedOnServer(page.saved()!.job!), false);
  }
  // A waiting reason the page knows is still said.
  const waiting = await sent({
    phase: "a_phase_from_later", errorCode: "publication_permission_ended", resumable: false,
  });
  assert.deepEqual(await waiting.controller.observe(), {
    ...running, reasonCode: "publication_permission_ended",
  });
});

test("a resume stays bound to uncertain and the job's identity stays strict", async () => {
  for (const answer of [
    { phase: "a_phase_from_later", errorCode: null, resumable: true },
    { phase: " ", errorCode: null, resumable: false },
    { phase: "pin_audio", errorCode: "something_new", resumable: true },
    { phase: "uncertain", errorCode: "publication_outdated_posted", resumable: true },
    { phase: "a_phase_from_later", errorCode: null, resumable: false, postId: "0x" + "9".repeat(64) },
  ])
    await assert.rejects((await sent(answer)).controller.observe(), changed);
  // An unknown reason with a resume offered is the ordinary uncertain song.
  const page = await sent({ phase: "uncertain", errorCode: "something_new", resumable: true });
  assert.deepEqual(await page.controller.observe(), {
    status: "reconciling", submissionId, resumable: true, reasonCode: "something_new",
  });
});

test("published, held, failed and saved on the server read and close as before", async () => {
  const cases = [
    {
      answer: { phase: "held", errorCode: "something_new", resumable: false },
      view: { status: "processing_failed", submissionId, reasonCode: "something_new", retryable: false, held: true },
    },
    {
      answer: { phase: "failed", errorCode: null, resumable: false },
      view: { status: "processing_failed", submissionId, reasonCode: "failed", retryable: false },
    },
    {
      answer: { phase: "catalog_confirm", errorCode: "publication_outdated_posted", resumable: false },
      view: { ...running, reasonCode: "publication_outdated_posted" },
    },
    {
      answer: { phase: "published", errorCode: null, resumable: false },
      view: { status: "published", submissionId, postId, postHref: `/#song-${postId}` },
    },
  ];
  for (const { answer, view } of cases) {
    const page = await sent(answer);
    page.server.listed = true;
    assert.deepEqual(await page.controller.observe(), view);
    await page.controller.close();
    assert.equal(page.saved(), null);
    assert.deepEqual(page.writes, []);
  }
});

test("an upload row that has a job counts the recording, in a phase this page does not know", async () => {
  const page = await sent(
    { phase: "a_phase_from_later", errorCode: null, resumable: false },
    { jobId: undefined, master: false, pending: "audio" },
  );
  const record = await page.controller.restore();
  assert.deepEqual([record?.jobId, record?.master, record?.pending], [jobId, true, null]);
  assert.deepEqual(await page.controller.observe(), running);
});
