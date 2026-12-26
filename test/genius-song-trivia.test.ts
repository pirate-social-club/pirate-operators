// Failure cases: wrong artist or edition, missing or stale source IDs, malformed or
// unrelated annotations, accidental lyrics in the quiz, leaking a token,
// a failed replacement, provider downtime blocking a post, duplicate work,
// stale questions surviving a title correction or withdrawal.
import assert from "node:assert/strict";
import { request as localRequest } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { requestTrivia } from "../services/song-trivia.ts";
import type { SongTrivia } from "../packages/community/song-trivia.ts";

// Cross the installed private listener, including its path and body checks.
function socket(directory: string) {
  return async (request: Request) => {
    const bytes = Buffer.from(await request.arrayBuffer());
    return new Promise<Response>((resolve, reject) => {
      const call = localRequest({
        socketPath: join(directory, "community-genius.sock"), path: new URL(request.url).pathname,
        method: request.method, signal: request.signal, agent: false,
      }, response => {
        const parts: Buffer[] = [];
        response.on("data", part => parts.push(part));
        response.once("error", reject);
        response.once("end", () => resolve(new Response(parts.length ? Buffer.concat(parts) : null, { status: response.statusCode })));
      });
      call.once("error", reject);
      call.end(bytes);
    });
  };
}

const token = "fixture-client-token";
const artist = "Harbor Ensemble";
const title = "Actual Web2 first song";
const hit = (id: number, name: string, label = title) => ({
  type: "song", result: { id, title: label, primary_artist: { name } },
});
function provider() {
  const paths: string[] = [];
  const requests: Request[] = [];
  const state = {
    noAnnotations: false,
    sourceId: 4,
    sourceTitle: title,
    sourceArtist: artist,
    unavailable: false,
    paths, requests,
    async send(request: Request) {
      const url = new URL(request.url);
      requests.push(request);
      if (request.headers.get("authorization") !== "Bearer " + token)
        return Response.json({ error: "declined" }, { status: 401 });
      if (state.unavailable) return new Response(null, { status: 429 });
      paths.push(url.pathname);
      const data = (response: object) => Response.json({ meta: { status: 200 }, response });
      if (url.pathname === "/search" && url.searchParams.get("q") === "music")
        return data({ hits: [] });
      if (url.pathname === "/songs/4")
        return data({ song: { ...hit(state.sourceId, state.sourceArtist, state.sourceTitle).result, release_date_components: { year: 2008, month: 7 },
          song_relationships: [
            { relationship_type: "samples", songs: [{ id: 40 }] },
            { relationship_type: "interpolates", songs: [] },
            { relationship_type: "remix_of", songs: [] },
            { relationship_type: "cover_of", songs: [] },
          ] } });
      if (url.pathname === "/referents" && url.searchParams.get("song_id") === "4" &&
          url.searchParams.get("text_format") === "plain" && url.searchParams.get("per_page") === "50")
        return data({ referents: state.noAnnotations ? [] : [
          { id: 20, song_id: 7, annotations: [{ verified: true, body: { plain: "A reference to baseball." } }] },
          { id: 21, song_id: 4, fragment: "private fragment", annotations: [
            { votes_total: -3, body: { plain: "A reference to boxing." } },
            { verified: true, body: { plain: "The recording includes a saxophone solo during the instrumental break." } },
          ] },
          { id: 22, song_id: 4, annotations: [
            { votes_total: 20, body: { dom: [{ tag: "p", children: ["The annotation explains the ", { tag: "em", children: ["metaphor"] }, " used throughout the chorus."] }] } },
          ] },
        ] });
      return new Response(null, { status: 404 });
    },
  };
  return state;
}

test("paired setup checks the token before replacing it and never reads it back", { timeout: 120_000 }, async (t) => {
  const p = provider(), f = await hostedWizardFixture({ genius: p.send });
  t.after(f.close);
  const body = { token, generation: 0 };
  assert.equal((await f.state()).genius?.connected, false);
  assert.notEqual((await f.raw("POST", "/api/web2/genius-save", body, { pair: false })).status, 200);
  assert.equal(p.requests.length, 0);
  const saved = await f.send("genius-save", body);
  assert.deepEqual(saved.outcome, { action: "genius-save", state: "token-saved" });
  assert.deepEqual(saved.genius, { connected: true, generation: 1 });
  assert.equal(JSON.stringify(saved).includes(token), false);
  const stored = await readFile(join(f.directory, "community-genius", "credential.json"), "utf8");
  assert.equal(stored.includes(token), false);
  await f.restart();
  assert.deepEqual((await f.state()).genius, saved.genius);
  assert.equal((await f.post("genius-save", body)).status, 409);
  const refused = await f.send("genius-save", { token: "declined-token", generation: 1 });
  assert.deepEqual(refused.outcome, { action: "genius-save", state: "declined" });
  assert.deepEqual(refused.genius, saved.genius);
  p.unavailable = true;
  assert.deepEqual((await f.send("genius-save", { token, generation: 1 })).outcome,
    { action: "genius-save", state: "unavailable" });
  assert.deepEqual((await f.send("genius-disconnect", { generation: 1 })).genius,
    { connected: false, generation: 2 });
});

test("a post stays unlinked until explicitly requested with a Genius ID and existing annotations", { timeout: 240_000 }, async (t) => {
  const p = provider(), wizard = await hostedWizardFixture({ genius: p.send });
  t.after(wizard.close);
  await wizard.send("genius-save", { token, generation: 0 });
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env } = f.application;
  env.COMMUNITY_GENIUS_SERVICE = { fetch: socket(wizard.directory) };
  const owner = await f.login();
  let id = "";
  p.paths.length = 0;
  p.unavailable = true;
  const { jobId } = await f.publish(owner, { beforeSeal: async (submission, postId) => {
    id = postId;
    const response = await owner.write(`/api/uploads/${submission}/artist`, "PUT",
      JSON.stringify({ artist }), { "content-type": "application/json" });
    assert.equal(response.status, 200);
  } });
  assert.equal(f.effects.broadcasts, 1);
  assert.equal(p.requests.length, 1, "publication did not issue a Genius API request");
  let now = Date.now();
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  const read = () => f.application.fetch(`/api/public/posts/${id}/trivia`);
  await f.application.fetch("/api/feed");
  await communityScheduled(env);
  await communityQueue({ messages: [{ body: { jobId }, ack() {}, retry() {} }] } as never, env);
  await communityScheduled(env);
  assert.equal((await read()).status, 204);
  assert.equal(p.requests.length, 1, "only explicit token validation has contacted Genius");
  const generate = (songId?: number) => socket(wizard.directory)(new Request("https://trivia.internal/generate", {
    method: "POST", body: JSON.stringify({ title, artist, generation: 1, songId }),
  }));
  for (const invalid of [undefined, 0, 4.2, -1]) assert.notEqual((await generate(invalid)).status, 200);
  assert.equal(p.requests.length, 1, "a missing or malformed ID never falls back to search");
  p.unavailable = false;
  p.sourceId = 5;
  assert.equal((await generate(4)).status, 204);
  p.sourceId = 4;
  p.sourceTitle = title + " (Live)";
  assert.equal((await generate(4)).status, 204);
  p.sourceTitle = title;
  p.sourceArtist = "Different Ensemble";
  assert.equal((await generate(4)).status, 204);
  p.sourceArtist = artist;
  p.noAnnotations = true;
  assert.equal((await generate(4)).status, 204, "release dates and song credits cannot produce a quiz");
  assert.deepEqual(p.paths, ["/songs/4", "/songs/4", "/songs/4", "/songs/4", "/referents"]);
  p.paths.length = 0;
  p.noAnnotations = false;
  await communityScheduled(env);
  assert.equal((await read()).status, 204);
  assert.deepEqual(p.paths, [], "adding an annotation on Genius does not start a check");
  // Exercise the private draft boundary. The owner action is previewed in Storybook.
  const request = { jobId, songId: 4, title, artist };
  const community = f.application.configuration().communityId;
  await requestTrivia(env.DB, env.COMMUNITY_GENIUS_SERVICE, community, request);
  await requestTrivia(env.DB, env.COMMUNITY_GENIUS_SERVICE, community, request);
  p.unavailable = true;
  const beforeRetry = p.requests.length;
  await communityScheduled(env);
  assert.equal((await read()).status, 202, "rate limit leaves a retry, no failed post");
  assert.equal(p.requests.length, beforeRetry + 1);
  p.unavailable = false;
  now += 61_000;
  await communityScheduled(env);
  const response = await read();
  assert.equal(response.status, 200);
  const quiz = await response.json() as SongTrivia;
  assert.equal(quiz.songId, 4);
  assert.doesNotMatch(JSON.stringify(quiz), /private fragment|fixture-client-token|baseball|boxing/i);
  const answers = quiz.questions.map(q => q.choices[q.answer]);
  assert.equal(answers.length, 2);
  assert.ok(quiz.questions.every(q => q.referentId === 21 || q.referentId === 22));
  assert.ok(answers.includes("Saxophone"));
  assert.ok(answers.includes("Metaphor"));
  assert.match(quiz.questions.find(q => q.referentId === 22)!.prompt, /describes one thing as another/);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  for (const q of quiz.questions) {
    assert.equal(q.choices.length, 4);
    assert.equal(new Set(q.choices).size, 4);
    assert.ok(q.choices[q.answer]);
  }
  await communityQueue({ messages: [{ body: { jobId }, ack() {}, retry() {} }] } as never, env);
  await communityScheduled(env);
  assert.deepEqual(p.paths, ["/songs/4", "/referents"]);
  assert.ok(p.requests.every(r => r.redirect === "error" && new URL(r.url).origin === "https://api.genius.com" && !r.url.includes(token)));
  const controller = f.application.configuration().controller.toLowerCase();
  const operator = owner.session.mossAddress.toLowerCase() === controller ? owner : await f.login("controller");
  const rename = await operator.write(`/api/operator/songs/${id}/title`, "POST",
    JSON.stringify({ title: "Different recording" }), { "content-type": "application/json" });
  assert.equal(rename.status, 200);
  assert.equal((await read()).status, 204);
  const withdraw = await operator.write(`/api/operator/songs/${id}/withdraw`, "POST",
    "{}", { "content-type": "application/json" });
  assert.equal(withdraw.status, 200);
  assert.equal((await read()).status, 204);
  await communityScheduled(env);
  assert.deepEqual(p.paths, ["/songs/4", "/referents"], "edits and withdrawal never start another lookup");
  assert.ok(p.requests.every(r => r.method === "GET"));
});
