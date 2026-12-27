// The signed release and the optional URL have separate lifetimes. Losing a
// seal reply, reopening a saved draft, or losing the generation reply must
// neither resubmit a release nor grant permission to start another job.
import { createRoot, flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { createCommunityComposerRuntime } from "../src/media/community-composer-runtime.ts";
import { browser, hostContext, mp3, service } from "../src/media/community-song.fixtures.ts";
import { simulatedTriviaDay } from "../../../services/song-trivia-jobs.ts";
import { triviaFixture } from "../../../test/fixtures/trivia-manual.ts";
import type { PublicationTrivia } from "../../../packages/community/trivia-jobs.ts";

function fixture() {
  const server = service(), saved = browser(), context = hostContext(), f = triviaFixture();
  const jobs = simulatedTriviaDay(context.owner.communityId, () => ({ owner: false, genius: true, router: true, dailyCents: 34 }));
  const published = vi.fn<PublicationTrivia["published"]>(event => {
    jobs.register(event, { ...f.host, post: { ...f.host.post, postRevision: event.postRevision } });
    jobs.published(event);
    jobs.published(event);
    throw Error("lost delivery reply");
  });
  const open = () => createRoot(() => createCommunityComposerRuntime({
    current: () => context, refreshFeed: async () => {}, platform: saved.platform, transport: server.transport,
    trivia: { ready: jobs.ready, published },
  }));
  const input = { title: f.host.post.title, lyrics: "Fixture lyrics", language: "en",
    file: mp3("master"), instrumental: mp3("instrumental"), vocals: mp3("vocals") };
  return { server, f, published, jobs, open, input };
}

test("only a successful post with a link dispatches, and generation cannot fail the post", async () => {
  for (const kind of ["success", "empty", "failed"]) {
    const { server, open, published, input, f, jobs } = fixture();
    const page = open();
    try {
      server.state.phase = "published";
      if (kind === "failed") server.fail("seal", 409);
      if (kind !== "empty") page.setGeniusLink(f.link);
      flush();
      if (kind === "failed") await expect(page.post(input)).rejects.toThrow();
      else expect((await page.post(input)).view.status).toBe("published");
      flush();
      if (kind === "success") {
        await vi.waitFor(() => expect(jobs.reserved()).toBe(34));
        expect(published).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(page.record()?.body)).not.toContain(f.link);
      } else expect(published).not.toHaveBeenCalled();
    } finally { page.dispose(); }
  }
});

test("a lost seal reply leaves the draft link recoverable but restore never triggers generation", async () => {
  const { server, open, published, input, f } = fixture();
  const first = open();
  try {
    first.setGeniusLink(f.link);
    flush();
    server.fail("seal", "lose");
    await expect(first.post(input)).rejects.toThrow();
    expect(published).not.toHaveBeenCalled();
  } finally { first.dispose(); }
  server.state.phase = "published";
  const second = open();
  try {
    await second.reconcile();
    flush();
    expect(second.geniusLink()).toBe(f.link);
    expect(server.publishes()).toBe(1);
    expect(published).not.toHaveBeenCalled();
  } finally { second.dispose(); }
});

test("an interrupted upload and Edit song each retain the optional field without authorizing delivery", async () => {
  const { server, open, published, input, f } = fixture();
  const first = open();
  try {
    first.setGeniusLink(f.link);
    flush();
    server.fail("audio", 503);
    await expect(first.post(input)).rejects.toThrow();
  } finally { first.dispose(); }
  const second = open();
  try {
    await second.reconcile();
    flush();
    expect(second.geniusLink()).toBe(f.link);
    await second.closeSaved();
  } finally { second.dispose(); }
  const third = open();
  try {
    await third.reconcile();
    flush();
    expect(third.geniusLink()).toBe(f.link);
    expect(server.publishes()).toBe(0);
    expect(published).not.toHaveBeenCalled();
  } finally { third.dispose(); }
});

test("same-runtime recovery of a lost reply never arms a saved URL", async () => {
  const { server, open, published, input, f } = fixture();
  const page = open();
  try {
    page.setGeniusLink(f.link);
    flush();
    server.fail("seal", "lose");
    await expect(page.post(input)).rejects.toThrow();
    server.state.phase = "published";
    await page.reconcile();
    flush();
    await Promise.resolve();
    expect(server.publishes()).toBe(1);
    expect(published).not.toHaveBeenCalled();
  } finally { page.dispose(); }
});
