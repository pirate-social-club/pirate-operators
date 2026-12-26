// Failure cases: wrong artist or edition, ambiguous matches, malformed or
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
    ambiguous: false,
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
      if (url.pathname === "/search")
        return data({ hits: [
          hit(1, "Different Ensemble"), hit(2, artist, title + " (Live)"),
          hit(3, artist + " (Tribute)"), hit(4, artist.toUpperCase()),
          ...(state.ambiguous ? [hit(5, artist)] : []),
        ] });
      if (url.pathname === "/songs/4")
        return data({ song: { ...hit(4, artist).result, release_date_components: { year: 2008, month: 7 },
          song_relationships: [
            { relationship_type: "samples", songs: [{ id: 40 }] },
            { relationship_type: "interpolates", songs: [] },
            { relationship_type: "remix_of", songs: [] },
            { relationship_type: "cover_of", songs: [] },
          ] } });
      if (url.pathname === "/referents" && url.searchParams.get("song_id") === "4" &&
          url.searchParams.get("text_format") === "plain" && url.searchParams.get("per_page") === "50")
        return data({ referents: [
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

test("published song gets one sourced quiz through maintenance, hidden after an edit", { timeout: 240_000 }, async (t) => {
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
  assert.equal(p.requests.length, 1, "publication did not wait for a Genius API request");
  let now = Date.now();
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  const read = () => f.application.fetch(`/api/public/posts/${id}/trivia`);
  await f.application.fetch("/api/feed");
  await communityScheduled(env);
  assert.equal((await read()).status, 202, "rate limit leaves a retry, no failed post");
  assert.equal(p.requests.length, 2);
  p.unavailable = false;
  now += 61_000;
  await communityScheduled(env);
  const response = await read();
  assert.equal(response.status, 200);
  const quiz = await response.json() as SongTrivia;
  assert.equal(quiz.songId, 4);
  assert.doesNotMatch(JSON.stringify(quiz), /private fragment|fixture-client-token|baseball|boxing/i);
  const answers = quiz.questions.map(q => q.choices[q.answer]);
  assert.ok(answers.includes("2008"));
  assert.ok(answers.includes("It samples another track"));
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
  assert.deepEqual(p.paths, ["/search", "/songs/4", "/referents"]);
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
  p.ambiguous = true;
  p.paths.length = 0;
  const result = await socket(wizard.directory)(new Request("https://trivia.internal/generate", {
    method: "POST", body: JSON.stringify({ title, artist, generation: 1 }),
  }));
  assert.equal(result.status, 204);
  assert.deepEqual(p.paths, ["/search"]);
});
