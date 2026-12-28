// Normal communityFetch and its default dependencies, actual Web2 Directory and
// Posts local chain, D1 lessons/history and issuer-authorized operator route.
// ACR/IPFS and ASR outputs are explicit offline fixtures; no provider spending.
// Failures first: first-song activation by old bindings, wrong/missing runtime,
// public-grant substitution, changed selection, missing CSRF, cross-account
// history, and private practice acquiring a publication or sponsorship intent.
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { admittedKaraokeAdapter } from "../services/karaoke-speech-adapter.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";
import { accounts, keys } from "../harness/runtime.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { studyOperatorRoute } from "../services/study-operator.ts";
import type { Env } from "../services/runtime.ts";
import type { StudyPrivateV5Env } from "../services/study-v5-profile.ts";
import type {
  StudySong,
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { communityTick } from "../services/community-application.ts";

/** For the times it prints: how long each answer of the chain takes. */
const CHAIN_REPLY_MS = 100;
/** For the row it prints: how long each answer of the database takes. */
const DATABASE_REPLY_MS = 20;

/** The database, with every answer of it `ms` later, and what was asked. The time
 * a request takes longer with it says how many answers it waits for in a row. */
function slowDatabase(db: D1Database, ms: number) {
  const asked: string[] = [], native = new WeakMap<object, D1PreparedStatement>(), sqlOf = new WeakMap<object, string>();
  const late = async <T>(sql: string, answer: () => Promise<T>) => {
    asked.push(sql.replace(/\s+/g, " ").trim().slice(0, 90));
    const value = await answer();
    await new Promise((done) => setTimeout(done, ms));
    return value;
  };
  const statement = (sql: string, target: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(target, { get(t, key) {
      if (key === "bind") return (...values: unknown[]) => statement(sql, t.bind(...values));
      const member = Reflect.get(t, key);
      if (["first", "all", "raw", "run"].includes(String(key)))
        return (...args: unknown[]) => late(sql, () => Reflect.apply(member, t, args) as Promise<unknown>);
      return typeof member === "function" ? member.bind(t) : member;
    } });
    native.set(proxy, target);
    sqlOf.set(proxy, sql);
    return proxy;
  };
  type Queries = Pick<D1Database, "prepare" | "batch">;
  const wrap = (target: Queries): Queries => new Proxy(target, { get(t, key) {
    if (key === "prepare") return (sql: string) => statement(sql, t.prepare(sql));
    if (key === "batch") return (all: D1PreparedStatement[]) =>
      late("BATCH " + (sqlOf.get(all.at(-1)!) ?? ""), () => t.batch(all.map((one) => native.get(one) ?? one)));
    const member: unknown = Reflect.get(t, key);
    if (typeof member !== "function") return member;
    if (key === "withSession") return (...args: unknown[]) => wrap(Reflect.apply(member, t, args) as Queries);
    return member.bind(t);
  } });
  return { db: wrap(db) as D1Database, asked };
}

async function ok<T>(response: Response): Promise<T> {
  const value = await response.json();
  assert.equal(response.status, 200, JSON.stringify(value));
  return value as T;
}
import { practicePage, practiceTab } from "./fixtures/member-practice.ts";
for (const named of [false, true]) test(
  named ? "a named tab resumes an open lesson with its header and original owner" : "ordinary Web2 login, song, private Study, assessment and history join without public consent or payment",
  { timeout: 120000 },
  async (t) => {
    const f = await web2FirstSongFixture({
      ...(named && { memberOrigins: [practicePage] }),
      lyrics:
        "We sail away\nThe tide is high\nWe sing tonight\nThe stars are bright\nWe find our way\nWe greet the day",
    });
    t.after(f.close);
    const app = f.application,
      config = app.configuration(),
      budget = speechRepairFixture({ communityId: config.communityId });
    t.after(budget.close);
    budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());
    const profile = {
      schema: "pirate.study-private-runtime/5",
      version: 5,
      chainId: 6343,
      communityId: config.communityId,
      sourceChainId: 6343,
      contract: config.postsContract,
      releaseHash: hashText(
        "offline private runtime identity; not a public V5 contract",
      ),
      speechPolicyHash: hashJson(budget.policy),
    };
    const operatorEnv = {
      ...budget.env,
      PAYMENT_CHAIN_ID: "6343",
      COMMUNITY_ID: config.communityId,
      OPERATOR_ADDRESS: accounts[2].address,
      ISSUER: accounts[1].address,
      STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
    } as Env & StudyPrivateV5Env;
    let heard = "",
      speechCalls = 0;
    const provider = {
      providerRetention: "stored" as const,
      async transcribe() {
        speechCalls++;
        return { text: heard, language: "en" };
      },
    };
    Object.assign(app.env, budget.env, {
      STUDY_RUNTIME: "private-v5",
      STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
      KARAOKE_SERVICE_MODE: "internal",
      KARAOKE_OPERATOR_ADDRESS: accounts[2].address,
      KARAOKE_SIGNER_PRIVATE_KEY: keys[1],
      KARAOKE_PAYMENT_CHAIN_ID: "6343",
      KARAOKE_OPERATOR: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          // This normal app uses wall-clock issuer requests; keep the explicit
          // fixture operator/budget clock current across first-song publication.
          budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());
          return (
            (await studyOperatorRoute(
              new Request(input, init),
              operatorEnv,
              budget.store,
              provider,
            )) ?? new Response("not_found", { status: 404 })
          );
        },
      },
    });
    // Service bindings alone leave the first-song release unchanged.
    assert.equal((await app.fetch("/api/study/song")).status, 404);
    const originalDeployment = app.env.COMMUNITY_DEPLOYMENT_PROFILE_JSON,
      originalAttachment = app.env.WEB2_PUBLISHING_ATTACHMENT_JSON;
    const selected = {
      schema: "pirate.community-private-practice/1",
      communityId: config.communityId,
      installationId: app.deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(app.deployment),
      activities: {
        study: { kind: "private-v5", profileHash: hashJson(profile) },
        karaoke: null,
        dance: null,
      },
    };
    app.env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify(selected);
    const caps = await ok<{ study: boolean; studyRuntime?: string }>(
      await app.fetch("/api/capabilities"),
    );
    assert.equal(caps.study, true);
    assert.equal(caps.studyRuntime, "private-v5");
    // Settings would link to /learning/v4/privacy, which a Web2 community does not serve.
    assert.equal("learningPolicy" in caps, false);
    const owner = await f.login(),
      other = await f.login("other");
    assert.equal(owner.challenge.kind, undefined);
    const published = await f.publish(owner);
    assert.equal(published.job.phase, "published");
    const view = await ok<{ posts: { manifest: { postId: string } }[] }>(
      await app.fetch("/api/feed"),
    );
    const postId = view.posts[0]!.manifest.postId;
    const get = (path: string) =>
      app.fetch(path, {
        headers: {
          cookie: owner.cookie,
          "x-study-account": owner.session.mossAddress,
        },
      });
    const post = (path: string, body: unknown) =>
      owner.write(path, "POST", JSON.stringify(body), {
        "content-type": "application/json",
        "x-study-account": owner.session.mossAddress,
      });
    const song = await ok<StudySong>(
        await get("/api/study/song?postId=" + postId),
      ),
      requestId = crypto.randomUUID();
    assert.equal(
      (
        await post("/api/study/lessons", {
          requestId,
          song,
          publication: { kind: "publication-bound" },
        })
      ).status,
      409,
    );
    let lesson = await ok<StudyLesson>(
      await post("/api/study/lessons", {
        requestId,
        song,
        publication: { kind: "private" },
      }),
    );
    const id = lesson.lessonId,
      base = "/api/study/lessons/" + id;
    if (named) {
      const tab = await practiceTab(app, owner);
      const resumed = await tab("study/lessons", { requestId: crypto.randomUUID(), song, resume: true, publication: { kind: "private" } });
      assert.equal((await ok<StudyLesson>(resumed)).lessonId, id);
      assert.equal(resumed.headers.get("x-study-lesson"), "open");
      assert.equal((await ok<StudyLesson>(await tab("study/lessons/" + id))).lessonId, id);
      while (lesson.current) {
        const path = "study/lessons/" + id + "/attempts";
        const opened = await ok<{ attempt: StudyAttempt }>(await tab(path, {
          presentationNumber: lesson.current.presentationNumber, takeNumber: lesson.current.takeNumber,
        }));
        heard = opened.attempt.line.text;
        const audio = new Uint8Array(40000);
        audio.set([0x1a, 0x45, 0xdf, 0xa3]);
        const result = await ok<StudyLessonSubmission>(await tab(path + "/" + opened.attempt.attemptId + "/audio", audio));
        assert.equal(result.attempt.state, "assessed");
        lesson = result.lesson;
      }
      assert.equal(lesson.status, "completed");
      const history = await ok<{ attempts: StudyAttempt[] }>(await tab("study/lessons/" + id + "/history", {}));
      assert.equal(history.attempts.length, lesson.progress.total);
      assert.equal(speechCalls, lesson.progress.total);
      assert.equal(budget.store.entries("studyPublication:").length, 0);
      return;
    }
    // Ways this can fail: the song is proved again although the feed just did; a
    // withdrawn song can still be opened or started from the kept proof; a lesson
    // starts on a kept proof; a wrong guess at the configuration decides
    // a lesson; a page whose session was replaced gets the lesson, which Study's
    // page now asks for beside its session check.
    await t.test("a song proved a moment ago opens Study, and a replaced session does not", async () => {
      const latest = "/api/study/lessons?song=" + encodeURIComponent(JSON.stringify(song)),
        songPath = "/api/study/song?postId=" + postId,
        refreshes: Promise<unknown>[] = [];
      const measured = async (request: () => Promise<Response>) => {
        const chain = f.chain.rpcMethods.length, start = performance.now(), response = await request(),
          body = (await response.json()) as { error?: string; lessonId?: string };
        return { status: response.status, body, ms: Math.round(performance.now() - start), chain: f.chain.rpcMethods.length - chain };
      };
      const begin = () => post("/api/study/lessons", { requestId: crypto.randomUUID(), song, publication: { kind: "private" } });
      const at = Date.now();
      app.env.PUBLIC_RESULTS = createPublicResults(() => at);
      app.env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
      await ok(await app.fetch("/api/feed"));
      f.chain.delayReplies(CHAIN_REPLY_MS);
      const opened = await measured(() => get(songPath)),
        read = await measured(() => get(latest)),
        started = await measured(begin),
        more = [await measured(begin), await measured(begin)],
        session = await measured(() => get("/api/session"));
      const database = app.env.DB, slow = slowDatabase(database, DATABASE_REPLY_MS);
      f.chain.delayReplies(0);
      const plain = [await measured(begin), await measured(begin), await measured(begin)].map(({ ms }) => ms).sort((a, b) => a - b)[1]!;
      app.env.DB = slow.db;
      const rows = [];
      for (const [name, request] of [["song", () => get(songPath)], ["lesson", () => get(latest)], ["newLesson", begin], ["session", () => get("/api/session")]] as const) {
        slow.asked.length = 0;
        const { ms, status } = await measured(request);
        rows.push({ name, status, ms, asked: slow.asked.length });
        if (name === "newLesson") console.log("practice-speed-row " + JSON.stringify(slow.asked));
      }
      app.env.DB = database;
      console.log("practice-speed-database " + JSON.stringify({ databaseReplyMs: DATABASE_REPLY_MS, newLessonWithoutDelay: plain, rows }));
      console.log("practice-speed-server " + JSON.stringify({ chainReplyMs: CHAIN_REPLY_MS, study: {
        song: [opened.ms, opened.chain], lesson: [read.ms, read.chain], newLesson: [started, ...more].map(({ ms, chain }) => [ms, chain]), session: [session.ms, session.chain] } }));
      assert.deepEqual([opened.status, opened.body, opened.chain], [200, song, 0]);
      assert.deepEqual([read.status, read.body.lessonId], [200, id]);
      assert.equal(started.status, 200);
      assert.equal(read.chain, 0, "an open lesson is read on the configuration of a moment ago");
      // Study's one request. Ways this can fail: going on with an open lesson
      // waits for the chain; two at once, or a reload, start two lessons.
      const lessons = () => app.db.prepare("SELECT count(*) n FROM study_lessons").first<number>("n"),
        enter = () => measured(() => post("/api/study/lessons",
          { requestId: crypto.randomUUID(), song, publication: { kind: "private" }, resume: true })),
        had = (await lessons())!;
      f.chain.delayReplies(CHAIN_REPLY_MS);
      const kept = await enter();
      f.chain.delayReplies(0);
      assert.deepEqual([kept.status, kept.chain, await lessons()], [200, 0, had]);
      const newest = await app.db.prepare("SELECT lesson_id FROM study_lessons ORDER BY started_at DESC,rowid DESC LIMIT 1").first<string>("lesson_id");
      assert.equal(kept.body.lessonId, newest);
      await ok(await post(`/api/study/lessons/${kept.body.lessonId}/abandon`, {}));
      const pressed = await Promise.all([enter(), enter()]), reloaded = await enter();
      assert.deepEqual([...pressed, reloaded].map(({ status }) => status), [200, 200, 200]);
      assert.equal(new Set([...pressed, reloaded].map(({ body }) => body.lessonId)).size, 1);
      assert.notEqual(reloaded.body.lessonId, kept.body.lessonId);
      assert.equal(await lessons(), had + 1);
      // A copy of the request is read first: giving it up must not hold the request.
      const oversized = await Promise.race([
        post("/api/study/lessons", { requestId: crypto.randomUUID(), song, publication: { kind: "private" }, resume: true, more: "x".repeat(200_000) }),
        new Promise<null>((resolve) => setTimeout(resolve, 10_000, null).unref()),
      ]);
      assert.equal(oversized?.status, 413, "an oversized request is refused, not left without an answer");
      assert.equal(await lessons(), had + 1);
      console.log("practice-speed-enter " + JSON.stringify({ chainReplyMs: CHAIN_REPLY_MS, openLesson: [kept.ms, kept.chain] }));
      const before = f.chain.rpcMethods.length;
      await app.fetch("/.well-known/pirate-community.json");
      assert.ok(started.chain > f.chain.rpcMethods.length - before, "a new lesson proves the configuration and its song itself");
      // What was kept is only a guess: a lesson starts under the live answer.
      app.env.PUBLIC_RESULTS.put(`authority:${config.communityId}`, { history: [{ ...config, name: "Another" }] }, at);
      const guessed = await measured(begin);
      assert.equal(guessed.status, 200);
      assert.ok(guessed.chain >= started.chain, "a wrong guess saves nothing");

      const again = await f.login(),
        replaced = await measured(() => app.fetch(latest, { headers: {
          cookie: again.cookie, "x-csrf-token": owner.session.csrf, "x-study-account": owner.session.mossAddress,
        } }));
      assert.deepEqual([replaced.status, replaced.body], [403, { error: "csrf_required" }]);

      const change = [`publicSong:${config.communityId}:${postId}`] as const;
      await app.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(...change, JSON.stringify({ withdrawnAt: Date.now() })).run();
      assert.deepEqual([(await get(songPath)).status, (await begin()).status], [404, 404]);
      await app.db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(...change).run();
      assert.equal((await get(songPath)).status, 200);
      await Promise.all(refreshes);
      app.env.PUBLIC_RESULTS = undefined;
      app.env.LIVE_WAIT_UNTIL = undefined;
    });
    assert.equal(
      (
        await ok<StudyLesson>(
          await post("/api/study/lessons", {
            requestId,
            song,
            publication: { kind: "private" },
          }),
        )
      ).lessonId,
      id,
    );
    assert.equal(
      (
        await app.fetch(base, {
          headers: {
            cookie: other.cookie,
            "x-study-account": other.session.mossAddress,
          },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.fetch(base + "/attempts", {
          method: "POST",
          headers: {
            cookie: owner.cookie,
            origin: app.deployment.origin,
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
      403,
    );
    while (lesson.current) {
      const opened = await ok<{ attempt: StudyAttempt; lesson: StudyLesson }>(
        await post(base + "/attempts", {
          presentationNumber: lesson.current.presentationNumber,
          takeNumber: lesson.current.takeNumber,
        }),
      );
      heard = opened.attempt.line.text;
      const audio = new Uint8Array(40000);
      audio.set([0x1a, 0x45, 0xdf, 0xa3]);
      const result = await ok<StudyLessonSubmission>(
        await owner.write(
          base + "/attempts/" + opened.attempt.attemptId + "/audio",
          "PUT",
          audio,
          {
            "x-study-account": owner.session.mossAddress,
            "content-type": "audio/webm",
            "x-study-duration-ms": "1000",
          },
        ),
      );
      assert.equal(result.attempt.state, "assessed");
      lesson = result.lesson;
    }
    assert.equal(lesson.status, "completed");
    assert.equal(speechCalls, lesson.progress.total);
    // Ways this can fail: reading a finished lesson asks the operator for its
    // signed result on the kept configuration, or on one the chain no longer has.
    await t.test("a finished lesson's result is asked for only after a live read of the configuration", async () => {
      const at = Date.now(), operator = app.env.KARAOKE_OPERATOR!, asked: number[] = [];
      app.env.KARAOKE_OPERATOR = {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          if (new URL(new Request(input, init).url).pathname.endsWith("/result")) asked.push(f.chain.rpcMethods.length);
          return operator.fetch(input, init);
        },
      } as typeof operator;
      app.env.PUBLIC_RESULTS = createPublicResults(() => at);
      app.env.PUBLIC_RESULTS.put(`authority:${config.communityId}`, { history: [{ ...config, name: "Another" }] }, at);
      assert.equal((await get(base)).status, 200);
      assert.deepEqual(asked, [], "nothing is asked under another configuration");
      app.env.PUBLIC_RESULTS = createPublicResults(() => at);
      await ok(await app.fetch("/api/feed"));
      const chain = f.chain.rpcMethods.length;
      assert.equal((await get(base)).status, 200);
      assert.equal(asked.length, 1);
      assert.ok(asked[0]! > chain, "the chain is asked before the result is");
      app.env.PUBLIC_RESULTS = undefined;
      app.env.KARAOKE_OPERATOR = operator;
    });
    assert.deepEqual(await ok(await post(base + "/publication", {})), {
      state: "private",
      receipt: null,
    });
    const history = await ok<{
      exportedAt: number;
      lesson: { state: { privateV5: { publication: { kind: string } } } };
      attempts: StudyAttempt[];
    }>(await post(base + "/history", {}));
    assert.equal(history.lesson.state.privateV5.publication.kind, "private");
    assert.equal(history.attempts.length, speechCalls);
    assert.equal(budget.store.entries("intent:").length, 0);
    assert.equal(budget.store.entries("sponsor:").length, 0);
    assert.equal(budget.store.entries("studyPublication:").length, 0);
    assert.equal(
      await app.db
        .prepare("SELECT count(*) n FROM study_publications")
        .first("n"),
      0,
    );
    assert.equal(app.env.COMMUNITY_DEPLOYMENT_PROFILE_JSON, originalDeployment);
    assert.equal(app.env.WEB2_PUBLISHING_ATTACHMENT_JSON, originalAttachment);
    for (const path of [
      "/api/karaoke/tickets",
      "/api/learning/public-results/on",
      "/api/dance/rooms",
      "/api/rewards",
      "/api/member-name",
    ])
      assert.equal((await app.fetch(path)).status, 404, path);
    for (const activity of ["karaoke", "dance"] as const) {
      app.env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify({
        ...selected,
        activities: {
          ...selected.activities,
          [activity]:
            activity === "karaoke"
              ? { kind: "private-v5", profileHash: hashJson(profile) }
              : {
                  kind: "private-v2",
                  policyHash: hashText("selected but not installed"),
                },
        },
      });
      assert.equal(
        (
          await app.fetch(
            activity === "karaoke"
              ? "/api/karaoke/enrollment"
              : "/api/dance/rooms",
          )
        ).status,
        503,
      );
    }
    app.env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify({
      ...selected,
      activities: {
        ...selected.activities,
        study: { kind: "private-v5", profileHash: hashText("wrong runtime") },
      },
    });
    assert.equal((await get(base)).status, 503);
    app.env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify(selected);
    const binding = app.env.KARAOKE_OPERATOR;
    app.env.KARAOKE_OPERATOR = undefined;
    assert.equal((await get(base)).status, 503);
    app.env.KARAOKE_OPERATOR = binding;
    assert.equal((await ok<StudyLesson>(await get(base))).lessonId, id);
    // Saved private export uses account/CSRF/D1 authority, even when the
    // separate speech/operator runtime is unavailable. Public permission does
    // not become necessary to read already saved private work.
    const speechBudget = app.env.SPEECH_BUDGET;
    app.env.KARAOKE_OPERATOR = undefined;
    app.env.SPEECH_BUDGET = undefined;
    const offlineHistory = await ok<typeof history>(
      await post(base + "/history", {}),
    );
    assert.ok(
      offlineHistory.exportedAt >= history.exportedAt &&
        offlineHistory.exportedAt <= Date.now(),
    );
    assert.deepEqual(
      { ...offlineHistory, exportedAt: history.exportedAt },
      history,
    );
    assert.equal(
      (
        await other.write(base + "/history", "POST", "{}", {
          "content-type": "application/json",
          "x-study-account": other.session.mossAddress,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.fetch(base + "/history", {
          method: "POST",
          headers: {
            cookie: owner.cookie,
            origin: app.deployment.origin,
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
      403,
    );
    assert.equal(
      (await get(base)).status,
      503,
      "new practice still requires the selected runtime",
    );
    app.env.KARAOKE_OPERATOR = binding;
    app.env.SPEECH_BUDGET = speechBudget;
    // An unrelated Directory title/revision change does not create a public
    // permission requirement for private work over the captured canonical song.
    // Preserve exact source/mode and no paid/public effect across the await.
    const db = app.env.DB,
      sql =
        "SELECT * FROM study_lessons WHERE account_id=? AND community_id=? AND request_id=?";
    let changed = false;
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, key) {
          if (key === "bind")
            return (...values: unknown[]) => wrap(target.bind(...values));
          if (key === "first")
            return async () => {
              const row = await target.first();
              if (!changed) {
                changed = true;
                await f.configureNextRevision();
              }
              return row;
            };
          const member = Reflect.get(target, key, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
    app.env.DB = new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (query: string) =>
            query === sql ? wrap(target.prepare(query)) : target.prepare(query);
        const member = Reflect.get(target, key, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const beforeLessons = await db
        .prepare("SELECT count(*) n FROM study_lessons")
        .first("n"),
      beforeBindings = budget.store.entries("studyV5PrivateBinding:").length;
    const raced = await post("/api/study/lessons", {
      requestId: crypto.randomUUID(),
      song,
      publication: { kind: "private" },
    });
    assert.equal(
      changed,
      true,
      "actual Directory change occurred inside the request",
    );
    assert.equal(raced.status, 200, await raced.clone().text());
    const privateContinuation = (await raced.json()) as StudyLesson;
    assert.deepEqual(privateContinuation.song, song);
    assert.equal(
      await db.prepare("SELECT count(*) n FROM study_lessons").first("n"),
      Number(beforeLessons) + 1,
    );
    // The operator holds a lesson from its first Record on, and only once.
    const bindings = () =>
      budget.store.entries("studyV5PrivateBinding:").length;
    assert.equal(bindings(), beforeBindings);
    for (let press = 0; press < 2; press++) {
      await ok(
        await post(
          `/api/study/lessons/${privateContinuation.lessonId}/attempts`,
          { presentationNumber: 1, takeNumber: 1 },
        ),
      );
      assert.equal(bindings(), beforeBindings + 1);
    }
    assert.equal(speechCalls, lesson.progress.total);
    const originalPrivate = await db
      .prepare("SELECT state_json FROM study_lessons WHERE lesson_id=?")
      .bind(privateContinuation.lessonId)
      .first<{ state_json: string }>();
    assert.equal(
      JSON.parse(originalPrivate!.state_json).privateV5.publication.kind,
      "private",
    );
    assert.equal(budget.store.entries("intent:").length, 0);
    assert.equal(budget.store.entries("sponsor:").length, 0);
    assert.equal(budget.store.entries("studyPublication:").length, 0);
    const artifact = {
      schema: "pirate.web2-private-study-acceptance/1",
      scope:
        "actual default app/Directory/Posts/D1/issuer/assessment; provider outputs simulated",
      communityId: config.communityId,
      postId,
      song,
      lessonId: id,
      status: lesson.status,
      graded: lesson.progress.firstPassCorrect,
      speechCalls,
      profileHash: hashJson(profile),
      historyPrivate: history.lesson.state.privateV5.publication.kind,
      offlineHistoryExport: true,
      unselectedActivities: "404",
      selectedUnjoinedActivities: "503",
      publicIntents: 0,
      preservedDeployment:
        app.env.COMMUNITY_DEPLOYMENT_PROFILE_JSON === originalDeployment,
      continuedPrivateLesson: privateContinuation.lessonId,
      continuedPrivateMode: JSON.parse(originalPrivate!.state_json).privateV5
        .publication.kind,
    };
    await mkdir(".local/web2-private-study-normal", { recursive: true });
    await writeFile(
      ".local/web2-private-study-normal/acceptance-" + Date.now() + ".json",
      JSON.stringify(artifact, null, 2) + "\n",
    );
    app.env.DB = db;
    // Ways this can fail: Study closes while the chain is only slow, or opens
    // and then refuses the answer that somebody speaks; it goes on
    // with a configuration that has just been replaced; the scheduler
    // stores results that count for prizes meanwhile.
    await t.test("Study goes on while the chain is only slow", async () => {
      const realNow = Date.now,
        latest = "/api/study/lessons?song=" + encodeURIComponent(JSON.stringify(song)),
        begin = () => post("/api/study/lessons", { requestId: crypto.randomUUID(), song, publication: { kind: "private" } }),
        statuses = async () => [
          (await get("/api/study/song?postId=" + postId)).status, (await get(latest)).status, (await get(base)).status, (await begin()).status,
        ];
      await f.chain.holdSafe();
      try {
        Date.now = () => realNow() + 700_000;
        await f.chain.rpc("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1_000)]);
        await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
        assert.equal((await app.fetch("/.well-known/pirate-community.json")).status, 503, "the safe block is too old");
        assert.deepEqual(await statuses(), [200, 200, 200, 200]);
        const own = await ok<StudyLesson>(await begin());
        // Study's one request goes on with it as well, by either way it is answered.
        for (const results of [undefined, createPublicResults()]) {
          app.env.PUBLIC_RESULTS = results;
          const entered = await ok<StudyLesson>(await post("/api/study/lessons",
            { requestId: crypto.randomUUID(), song, publication: { kind: "private" }, resume: true }));
          assert.equal(entered.lessonId, own.lessonId);
        }
        app.env.PUBLIC_RESULTS = undefined;
        const
          attempts = `/api/study/lessons/${own.lessonId}/attempts`,
          { attempt } = await ok<{ attempt: StudyAttempt }>(await post(attempts, {
            presentationNumber: own.current!.presentationNumber, takeNumber: own.current!.takeNumber,
          })),
          speak = async () => {
            const response = await owner.write(`${attempts}/${attempt.attemptId}/audio`, "PUT", new Uint8Array(8), {
              "x-study-account": owner.session.mossAddress, "content-type": "audio/webm", "x-study-duration-ms": "10",
            });
            return { status: response.status, ...((await response.json()) as { error?: string }) };
          };
        // Too short to be judged, and refused for that alone.
        const spoken = await speak();
        assert.ok(spoken.status >= 400 && spoken.status < 500, JSON.stringify(spoken));
        const warned: string[] = [], warn = console.warn;
        console.warn = (line: string) => { warned.push(String(line)); };
        try {
          await assert.rejects(communityTick(app.env), /community_authority_unavailable/);
        } finally {
          console.warn = warn;
        }
        assert.deepEqual(warned.filter((line) => line.includes("study")), [], "nothing for prizes was tried");
        await f.configureNextRevision();
        await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
        assert.deepEqual(await statuses(), [503, 503, 503, 503], "a changed configuration closes it");
      } finally {
        Date.now = realNow;
      }
    });
  },
);

// The block of approval 4 can be replaced after the site was restarted for it.
// Ways this can fail:
// 1. Study and Karaoke go on, and spend the speech budget, under a configuration
//    that does not have them.
// 2. They stay off after the approval is back.
// 3. The rest of the site stops with them.
// 4. A Karaoke take whose socket was already open starts the speech service again.
// 5. A take loses a part of the song because the chain fails or does not answer.
test("an installed site offers Study and Karaoke only while the chain has the approval for them", { timeout: 120_000 }, async (t) => {
  const f = await web2FirstSongFixture({ authorizationVersion: 2, nativeOriginal: true });
  t.after(f.close);
  const app = f.application, config = app.configuration();
  const budget = speechRepairFixture({ communityId: config.communityId });
  t.after(budget.close);
  const contract = (await f.chain.deployLearningResultsV5()).toLowerCase() as `0x${string}`;
  const profile = {
    schema: "pirate.study-private-runtime/5", version: 5, chainId: 6343, communityId: config.communityId,
    sourceChainId: 6343, contract, releaseHash: hashText("offline private runtime identity"),
    speechPolicyHash: hashJson(budget.policy),
  };
  const activity = { kind: "private-v5", profileHash: hashJson(profile) };
  Object.assign(app.env, budget.env, {
    STUDY_RUNTIME: "private-v5", STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
    KARAOKE_SERVICE_MODE: "internal", KARAOKE_OPERATOR_ADDRESS: accounts[2].address,
    KARAOKE_OPERATOR_ORIGIN: app.deployment.origin, KARAOKE_SIGNER_PRIVATE_KEY: keys[1],
    KARAOKE_COMMUNITY_ADDRESS: accounts[1].address, KARAOKE_PAYMENT_CHAIN_ID: "6343",
    KARAOKE_PAYMENT_ASSET: "native", KARAOKE_RPC_URL: app.deployment.rpcUrl,
    KARAOKE_OPERATOR: { fetch: async () => assert.fail("nothing may reach the operator") },
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1", communityId: config.communityId,
      installationId: app.deployment.directoryProfile.installationId, deploymentDigest: hashJson(app.deployment),
      activities: { study: activity, karaoke: activity, dance: null },
    }),
  });
  const look = async () => {
    const caps = await ok<{ study: boolean; learningServiceMode?: string }>(await app.fetch("/api/capabilities"));
    // Not the feed: its index refuses a replaced block until it is recovered.
    assert.equal((await app.fetch("/.well-known/pirate-client.json")).status, 200);
    return [caps.study, caps.learningServiceMode, (await app.fetch("/api/study/song")).status === 503];
  };
  let ordinal = 0;
  const sing = () => admittedKaraokeAdapter({
    env: { ...budget.env, STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile), RPC_URL: app.deployment.rpcUrl },
    store: budget.store, ticketId: "open-take", learnerGeneration: 1, apiKey: "fixture-key", admissionRequired: true,
    connect: async () => { ordinal++; return { accept() {}, send() {}, close() {}, addEventListener() {} }; },
  }).start({ sessionId: "open-take", attemptId: "open-take", initialSequence: 0, onMessage: async () => {} });
  const on = [true, "internal", false], off = [false, undefined, true];
  await f.chain.holdSafe();
  const before = await f.chain.rpc("evm_snapshot", []);
  await f.chain.publishPrivatePracticeRevision(contract);
  assert.deepEqual(await look(), on, "included, and not safe yet");
  await sing();
  assert.equal(await f.chain.rpc("evm_revert", [before]), true);
  assert.deepEqual(await look(), off, "its block was replaced");
  await assert.rejects(sing(), /private_practice_approval_missing/);
  assert.equal(ordinal, 1);
  assert.equal(budget.store.entries("karaokeSpeechDispatch:").length, 1, "nothing was reserved");
  await f.chain.publishRevision(current => current);
  assert.deepEqual(await look(), on, "included again");
  await sing();
  assert.equal(ordinal, 2);
  f.chain.unavailable(true);
  await sing();
  assert.equal(ordinal, 3, "the chain refuses to answer");
  f.chain.unavailable(false);
  f.chain.delayReplies(12_000);
  const began = Date.now();
  await sing();
  assert.equal(ordinal, 4, "the chain is silent");
  assert(Date.now() - began < 6_000, "the song does not wait for it");
  f.chain.delayReplies(0);
  f.chain.releaseSafe();
  assert.deepEqual(await look(), on, "safe");
});
