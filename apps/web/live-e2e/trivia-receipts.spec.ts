// Two isolated Chromium contexts, with only an intercepted fixture origin.
// No installed host, application UI, service credentials or network provider.
import { expect, test, type BrowserContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { TriviaFault } from "../../../services/song-trivia-machine.ts";
import { triviaStore } from "../../../services/song-trivia-sqlite.ts";
import { triviaStep } from "../../../services/song-trivia-step.ts";
import { passage, triviaFixture } from "../../../test/fixtures/trivia-manual.ts";
import { hostContext, service } from "../src/media/community-song.fixtures.ts";
import { publicationService, type Published } from "../test/trivia-published.ts";

async function publish(title: string, artist: string) {
  const server = service();
  const accepted: Published[] = [];
  const { transport } = publicationService(server, hostContext(), post => accepted.push(post));
  const reserve = await transport("/api/uploads", {
    method: "POST", headers: { "idempotency-key": randomUUID() }, body: JSON.stringify({ title }),
  });
  const { submissionId, postId } = await reserve.json();
  const path = "/api/uploads/" + submissionId;
  await transport(path + "/artist", { method: "PUT", body: JSON.stringify({ artist }) });
  await transport(path + "/audio", { method: "PUT" });
  const { jobId } = await (await transport(path + "/seal", { method: "POST" })).json();
  const job = "/api/jobs/" + encodeURIComponent(jobId);
  await transport(job);
  server.state.phase = "published";
  const proof = "/api/public/posts/" + postId + "/proof";
  await transport(proof);
  expect(accepted).toHaveLength(0); // No matching published job read yet.
  await transport(job);
  await transport(proof);
  expect(accepted).toHaveLength(1);
  return accepted[0];
}

type Action = { revision: string; request?: string; submit?: true; url?: string };

async function client(context: BrowserContext, handle: (action: Action) => unknown, loseFirst = false) {
  const origin = "https://receipt.invalid";
  await context.route("**/*", async route => {
    const request = route.request();
    if (request.url() === origin + "/") return route.fulfill({ contentType: "text/html", body: "<title>Fixture</title>" });
    if (request.url() !== origin + "/owner" || request.method() !== "POST") return route.abort();
    const action = request.postDataJSON() as Action;
    try {
      const result = handle(action);
      if (loseFirst && action.submit) {
        loseFirst = false;
        return route.abort("failed"); // SQLite has already committed.
      }
      return route.fulfill({ json: result ?? null });
    } catch (error) {
      if (!(error instanceof TriviaFault)) throw error;
      return route.fulfill({ json: { refused: error.code } });
    }
  });
  const page = await context.newPage();
  await page.goto(origin);
  return (action: Action) => page.evaluate(async message => {
    const response = await fetch("/owner", { method: "POST", body: JSON.stringify(message) });
    return response.json();
  }, action);
}

for (const mode of ["Add", "Refresh"]) test(mode + " acknowledgement lost across contexts and a dispatch with no reply", async ({ browser }) => {
  const f = triviaFixture();
  const post = await publish(f.host.post.title, f.host.post.artist);
  const revision = post.postRevision;
  const owner = "operator";
  const policy = { ownerId: owner, genius: true, router: true, now: Date.UTC(2026, 11, 27),
    model: "simulator", dailyCents: 500, inputNanoUsd: 8000, outputNanoUsd: 40000 };
  const directory = mkdtempSync(join(tmpdir(), "trivia-receipts-"));
  const file = join(directory, "fixture.db");
  let db = new DatabaseSync(file);
  const open = () => triviaStore(db, post.communityId, () => policy);
  let store = open();
  function restart() {
    db.close();
    db = new DatabaseSync(file);
    store = open();
    store.recover();
  }
  const run = (id: string) => Effect.runPromise(triviaStep(store, id, f.host));
  // Session and published binding come from the fixture, never a submitted actor or title.
  const handle = (principal: string) => (action: Action) => {
    if (action.revision !== revision) throw new TriviaFault("fenced");
    if (!action.request) {
      if (action.submit) throw new TriviaFault("invalid");
      return store.pendingManual(post, principal);
    }
    if (action.submit) store.manual(post, principal, action.request, action.url);
    return store.manualReceipt(post, principal, action.request);
  };
  const first = await browser.newContext({ serviceWorkers: "block" });
  const second = await browser.newContext({ serviceWorkers: "block" });
  try {
    store.register(post);
    if (mode === "Refresh") {
      await run(store.manual(post, owner, randomUUID(), f.link));
      expect(store.study(post)?.questions).toHaveLength(2);
      f.notes.push(passage(3, "The old clock stopped at midnight during a power cut. The neighbors kept its hands in place to remember the evening."));
    }
    const before = store.reserved(), quiz = store.study(post), attempts = f.stages.length;
    const send = await client(first, handle(owner), true);
    const request = randomUUID();
    const submit = { revision, request, submit: true as const, url: mode === "Add" ? f.link : undefined };
    await expect(send({ ...submit, revision: "stale" })).resolves.toEqual({ refused: "fenced" });
    await expect(send(submit)).rejects.toThrow(/fetch/i);
    await first.close();
    restart();
    const read = await client(second, handle(owner));
    const pending = await read({ revision }); // This context has no copy of the original ID.
    expect(pending).toEqual({ state: "running", revision, receipt: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(await read({ revision, request })).toEqual(pending);
    expect(await read({ revision, request: randomUUID() })).toBeNull();
    expect(await read(submit)).toEqual(pending);
    expect(await read({ ...submit, url: "https://genius.com/songs/42" })).toEqual({ refused: "invalid" });
    expect(await read({ ...submit, request: randomUUID() })).toEqual({ refused: "busy" });
    expect(store.queued()).toHaveLength(1);
    expect(store.reserved()).toBe(before);
    expect(f.stages).toHaveLength(attempts);
    const [id] = store.queued();
    const complete = f.host.complete;
    f.host.complete = async input => { await complete(input); throw Error("Simulated missing completion"); };
    await expect(run(id)).rejects.toThrow();
    const amount = store.reserved(), reads = f.requests.length;
    expect(amount).toBeGreaterThan(before);
    expect(f.stages.slice(attempts)).toEqual(["write"]);
    restart();
    const uncertain = { ...pending, state: "uncertain" };
    policy.genius = false;
    expect(await read({ revision, request })).toEqual(uncertain);
    expect(await read({ revision })).toEqual(uncertain);
    policy.ownerId = "other";
    expect(await read({ revision, request })).toEqual({ refused: "denied" });
    expect(await read({ revision })).toEqual({ refused: "denied" });
    policy.genius = true;
    expect(await read({ ...submit, request: randomUUID() })).toEqual({ refused: "denied" });
    policy.ownerId = owner;
    expect(await read(submit)).toEqual(uncertain);
    expect(await read({ ...submit, request: randomUUID() })).toEqual({ refused: "busy" });
    await run(id);
    expect(store.queued()).toEqual([]);
    expect(store.study(post)).toEqual(quiz);
    expect(store.reserved()).toBe(amount);
    expect(f.stages.slice(attempts)).toEqual(["write"]);
    expect(f.requests).toHaveLength(reads);
    expect(db.prepare("SELECT count(*) AS n FROM trivia_jobs WHERE amount>0").get()?.n).toBe(mode === "Refresh" ? 2 : 1);

    const renamed = { ...post, title: "New title", order: 2, postRevision: revision + "-edit-2" };
    store.register(renamed);
    restart();
    expect(await read({ revision, request })).toEqual({ refused: "denied" });
    expect(() => store.manual(renamed, owner, request, f.link)).toThrow("trivia_invalid");
    expect(store.pendingManual(renamed, owner)).toBeUndefined();
    expect(store.study(renamed)).toBeUndefined();
    expect(store.queued()).toEqual([]);
    expect(store.reserved()).toBe(amount);
    // A different request, edit, or owner cannot escape an unresolved dispatch.
    const fresh = randomUUID();
    expect(() => store.manual(renamed, owner, fresh, f.link)).toThrow("trivia_busy");
    expect(store.manualReceipt(renamed, owner, fresh)?.state).toBe("refused");
    policy.ownerId = "successor";
    restart();
    expect(() => store.manual(renamed, policy.ownerId, randomUUID(), f.link)).toThrow("trivia_busy");
    expect(() => store.published(renamed, f.link)).toThrow("trivia_busy");
    await run(id);
    expect(store.phase(id)).toBe("uncertain");
    expect(store.reserved()).toBe(amount);
    expect(store.queued()).toEqual([]);
    expect(store.study(renamed)).toBeUndefined();
    expect(f.stages.slice(attempts)).toEqual(["write"]);
    expect(f.requests).toHaveLength(reads);
    expect(db.prepare("SELECT count(*) AS n FROM trivia_jobs").get()?.n).toBe(mode === "Refresh" ? 2 : 1);
  } finally {
    await Promise.all([first.close(), second.close()]);
    if (db.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
