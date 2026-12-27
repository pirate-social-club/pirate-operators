import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { createRoot, flush } from "solid-js";
import type { PublicationTrivia, TriviaPublication } from "../../../packages/community/trivia-jobs.ts";
import { TriviaFault } from "../../../services/song-trivia-machine.ts";
import { triviaStore } from "../../../services/song-trivia-sqlite.ts";
import { triviaStep } from "../../../services/song-trivia-step.ts";
import { triviaFixture } from "../../../test/fixtures/trivia-manual.ts";
import type { CommunityFeed, CommunitySessionView } from "../src/api-contract.ts";
import { createCommunityComposerRuntime } from "../src/media/community-composer-runtime.ts";
import { triviaDraft } from "../src/media/trivia-draft.ts";
import { browser, hostContext, mp3, service } from "../src/media/community-song.fixtures.ts";
import type { ShellIntegrations } from "../src/shell/interfaces.ts";

import type { savedReadiness } from "./trivia-readiness.ts";

type Event = TriviaPublication & { url: string };
type Published = Parameters<ReturnType<typeof triviaStore>["register"]>[0] & {
  publisherId: string; transactionHash: string;
};

// Single-post fixture. The existing song stand-in owns uploads and proofs.
// This transport adds its missing artist acknowledgement and keeps a digest
// of the actual reservation bytes, independently of any browser handover.
function publicationService(server: ReturnType<typeof service>, context: ReturnType<typeof hostContext>,
                            register: (post: Published) => void) {
  let body = "", artist = "", submission = "", published = false;
  const transport: typeof fetch = async (input, init) => {
    const path = String(input);
    const upload = server.uploads.find(row => row.submissionId === submission);
    if (upload && init?.method === "PUT" && path === "/api/uploads/" + submission + "/artist") {
      if (upload.jobId) throw Error("Artist is sealed");
      artist = JSON.parse(String(init.body)).artist;
      return Response.json({ artist });
    }
    const response = await server.transport(input, init);
    if (!response.ok) return response;
    if (path === "/api/uploads" && init?.method === "POST") {
      const row = await response.clone().json() as { submissionId: string };
      submission = row.submissionId;
      body = String(init.body);
    } else if (upload?.jobId && path.startsWith("/api/jobs/")) {
      const job = await response.clone().json() as { jobId: string; postId: string; submissionId: string; phase: string };
      published = job.phase === "published" && job.jobId === upload.jobId &&
        job.postId === upload.postId && job.submissionId === submission;
    } else if (published && upload && path === "/api/public/posts/" + upload.postId + "/proof") {
      const proof = await response.clone().json() as {
        post: { postId: string; communityId: string; authorId: string }; transactionHash: string;
      };
      const feed = await (await server.transport("/api/feed")).json() as CommunityFeed;
      const listed = feed.posts.find(row => row.manifest.postId === upload.postId);
      if (!listed || !artist || feed.communityId !== context.owner.communityId ||
          proof.post.communityId !== feed.communityId || proof.post.postId !== upload.postId ||
          proof.post.authorId !== context.owner.authorId || listed.manifest.authorId !== proof.post.authorId ||
          listed.transactionHash !== proof.transactionHash) throw Error("Unverified fixture publication");
      register({
        communityId: feed.communityId, postId: upload.postId, submissionId: submission,
        postRevision: "0x" + createHash("sha256").update(body).digest("hex"),
        order: 1, title: upload.title, artist, publisherId: proof.post.authorId, transactionHash: proof.transactionHash,
      });
    }
    return response;
  };
  return { transport, body: () => body };
}

export function integrationFixture(settings?: ReturnType<typeof savedReadiness>) {
  const directory = mkdtempSync(join(tmpdir(), "trivia-join-"));
  const file = join(directory, "jobs.db");
  const source = triviaFixture(), server = service(), context = hostContext(), storage = browser();
  const policy = { genius: true, router: true, ownerId: "0x" + "44".repeat(20), dailyCents: 34,
    now: Date.UTC(2026, 11, 27), model: "simulator", inputNanoUsd: 8000, outputNanoUsd: 40000 };
  server.state.phase = "published";
  let db = new DatabaseSync(file);
  const connect = () => {
    const store = triviaStore(db, context.owner.communityId, () => settings ? { ...policy, ...settings.policy() } : policy);
    settings?.attach(db);
    return store;
  };
  let store = connect();
  let trusted: Published | undefined;
  const servicePort = publicationService(server, context, post => {
    store.register(post);
    trusted = post;
  });
  const listeners = new Set<() => void>();
  const notify = () => { for (const read of listeners) read(); };
  function deliver(event: Event) {
    if (!trusted || event.communityId !== trusted.communityId || event.postId !== trusted.postId ||
        event.submissionId !== trusted.submissionId || event.postRevision !== trusted.postRevision)
      throw Error("Unbound publication");
    const id = store.published(trusted, event.url);
    notify();
    return id;
  }
  const events: Event[] = [], receipts: string[] = [];
  let beforeAccept: ((event: Event) => void) | undefined;
  const trivia: PublicationTrivia = {
    ready: () => settings?.ready() ?? (policy.genius && policy.router),
    published(event) {
      events.push(event);
      const accept = () => {
        beforeAccept?.(event);
        receipts.push(deliver(event));
        throw Error("Lost enqueue acknowledgement");
      };
      return settings ? settings.handover(accept) : accept();
    },
  };
  const open = () => createRoot(() => createCommunityComposerRuntime({
    current: () => context, transport: servicePort.transport, platform: storage.platform,
    refreshFeed: async () => {}, trivia,
  }));
  let composer = open();
  function postSong(url = source.link) {
    composer.setGeniusLink(url);
    flush();
    return composer.post({ title: source.host.post.title, artist: source.host.post.artist,
      language: "en", lyrics: "First line\nSecond line\nThird line\nFourth line",
      file: mp3("master"), instrumental: mp3("instrumental"), vocals: mp3("vocals") });
  }

  function page(asOwner: boolean) {
    const post = trusted!;
    const { communityId, postId, title, artist, publisherId, transactionHash } = post;
    const feed: CommunityFeed = { schema: "pirate.community-feed/1", communityId, posts: [{
      manifest: { schema: "pirate.community-post/4", postId, authorId: publisherId,
        title, language: "en", rating: "general", publishedAt: Math.floor(policy.now / 1000) },
      artist, transactionHash, audioUrl: "/api/public/posts/" + postId + "/audio", postUrl: "/#song-" + postId,
    }] };
    const principal = asOwner ? policy.ownerId : context.owner.authorId;
    const session: CommunitySessionView = { ...context.session, authorId: principal, communityId,
      ...(asOwner ? { operator: true } : {}) };
    const integrations: ShellIntegrations = {
      version: 1,
      songTrivia(target) {
        if (principal !== policy.ownerId || !target.operator || target.actorId !== principal ||
            target.communityId !== communityId || target.postId !== postId || target.transactionHash !== transactionHash ||
            target.publisherId !== publisherId || target.title !== title || target.artist !== artist) return;
        return {
          read: () => store.status(post),
          subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
          generate(url) {
            try { store.manual(post, principal, randomUUID(), url); }
            catch (error) {
              // A refused request did not change the durable status.
              if (error instanceof TriviaFault) return;
              throw error;
            }
            notify();
          },
        };
      },
    };
    return { feed, session, integrations };
  }

  return {
    server, source, page, events, receipts, deliver, postSong,
    beforeDelivery(check: (event: Event) => void) { beforeAccept = check; },
    get composer() { return composer; },
    get reservationBody() { return servicePort.body(); },
    get post() { return trusted!; },
    get store() { return store; },
    jobCount: () => Number(db.prepare("SELECT count(*) AS total FROM trivia_jobs").get()?.total),
    savedResults: () => JSON.stringify([
      db.prepare("SELECT * FROM trivia_posts").all(), db.prepare("SELECT * FROM trivia_jobs").all(),
    ]),
    study: (postId: string) => trusted && trusted.postId === postId ? store.study(trusted) : undefined,
    async run(id: string) {
      if (settings) await settings.beforeWake();
      // Reading, dispatch and result acceptance all consult the same job's
      // captured connection generations, including after a reconnect.
      const worker = settings ? triviaStore(db, context.owner.communityId, () => ({ ...policy, ...settings.policy(id) })) : store;
      try { await Effect.runPromise(triviaStep(worker, id, source.host)); }
      finally { notify(); }
    },
    reopenComposer() { composer.dispose(); composer = open(); },
    restart() {
      if (listeners.size) throw Error("Close the page before restarting the fixture");
      db.close();
      db = new DatabaseSync(file);
      store = connect();
      store.recover();
    },
    close() {
      const draft = composer.record();
      if (draft) triviaDraft(draft).save();
      composer.dispose();
      if (trusted) sessionStorage.removeItem("study-trivia/" + trusted.postId);
      if (db.isOpen) db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
