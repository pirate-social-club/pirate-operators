import test from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { accounts } from "../harness/runtime.ts";
import { digest } from "../packages/protocol/index.ts";
import { StudyLessonStore } from "../packages/study/lesson-store.ts";
import {
  telegramStudyFacts,
  type TelegramStudyContext,
  type TelegramStudyFence,
} from "../packages/study/telegram-publication.ts";
import {
  liveStudy,
  type StudyCommunityPorts,
} from "../services/study-community.ts";
import { studyBinding } from "../services/study-operator.ts";
import { studyPublicationFixtureV4 } from "./study-publication-fixture.ts";
import {
  validateStudyOffer,
  type StudyLessonOfferV4,
} from "../packages/study/operator-contract.ts";
import { STUDY_LESSON_NO_DEADLINE } from "../packages/study/lesson.ts";

test("connected Telegram channel is frozen by the issuer; trial cannot enter a public Study binding", () => {
  const offer: StudyLessonOfferV4 = {
    lessonId: "channel-lesson-fixture",
    learner: `0x${"1".repeat(40)}`,
    sourceDigest: `0x${"2".repeat(64)}`,
    authorizationId: `0x${"3".repeat(64)}`,
    startedAt: 1800000000000,
    expiresAt: STUDY_LESSON_NO_DEADLINE,
    exercises: [1, 2, 3, 4].map((ordinal) => ({
      ordinal,
      lineId: `0x${String(ordinal).repeat(64)}` as `0x${string}`,
      language: "en",
    })),
  };
  assert.equal(
    validateStudyOffer(
      { ...offer, speechChannel: "telegram-linked" },
      1800000000,
      4,
    ),
    validateStudyOffer(offer, 1800000000, 4),
  );
  assert.throws(
    () =>
      validateStudyOffer(
        { ...offer, speechChannel: "telegram-trial" as never },
        1800000000,
        4,
      ),
    /invalid_study_speech_channel/,
  );
});

test("a lesson of the Telegram channel keeps its grant; the website and another grant can neither resume nor relabel it", async () => {
  const f = await studyPublicationFixtureV4(20171);
  try {
    const wallet = accounts[5].address.toLowerCase();
    const row = await f.db
      .prepare(
        "SELECT b.account_id,a.authorization_id FROM credential_bindings b JOIN learning_authorizations a ON a.account_id=b.account_id WHERE b.namespace='moss' AND b.subject=? AND a.state='recorded' ORDER BY a.issued_at DESC LIMIT 1",
      )
      .bind(wallet)
      .first<{ account_id: string; authorization_id: Hex }>();
    assert.ok(row);
    const authority = {
      async fetch(url: RequestInfo | URL, init?: RequestInit) {
        const input = (await new Request(url, init).json()) as {
          fence: TelegramStudyFence;
          context: TelegramStudyContext;
        };
        return Response.json({
          schema: "pirate.study.telegram-fence-observation/1",
          hash: input.fence.hash,
          contextHash: digest(input.context),
          allowed: true,
        });
      },
    } as Fetcher;
    f.env.STUDY_TELEGRAM_AUTHORITY = authority;
    f.operatorEnv.STUDY_TELEGRAM_AUTHORITY = authority;
    const ports: StudyCommunityPorts = {
      env: f.env,
      config: f.config,
      reads: f.ports.publicReads!,
      now: f.clock,
      db: f.db,
    };
    const session = { account_id: row.account_id, wallet };
    const startedAt = f.clock();
    let allowed = true;
    const telegram = (grantId: string) => {
      const facts = telegramStudyFacts({
        schema: "pirate.study.telegram-publication-fence/1",
        version: 1,
        grantId,
        actor: {
          communityId: f.config.communityId,
          botId: "90001",
          generation: 1,
          userId: "101",
          chatId: "101",
        },
        accountId: row.account_id,
        authorityVersion: "fixture_authority_1",
      });
      return liveStudy(ports, session, {
        fence: { facts, hash: digest(facts) as Hex },
        authorizationId: row.authorization_id,
        startedAt,
        async check() {
          assert.ok(allowed, "fixture_link_unavailable");
        },
      });
    };
    const requestId = "fixture_linked_start_0001";
    f.lose("/study/bind");
    await assert.rejects(telegram("fixture_grant_1").start(requestId, f.song));
    const store = new StudyLessonStore(f.db);
    const owner = {
      accountId: row.account_id,
      communityId: f.config.communityId,
    };
    const saved = await store.byRequest(owner, requestId);
    assert.ok(saved);
    const state = store.state(saved);
    assert.equal(state.telegram?.authorizationId, row.authorization_id);
    assert.equal(state.startedAt, startedAt);

    const website = liveStudy(ports, session);
    const refusedByWebsite = async () => {
      for (const attempt of [
        () => website.start(requestId, f.song),
        () => website.get(saved.lesson_id),
        () => website.open(saved.lesson_id, 1, 1),
      ])
        await assert.rejects(attempt(), /study_lesson_channel_changed/);
      assert.equal(await website.latest(f.song), null);
    };
    // First the draft whose operator answer was lost, then the bound lesson.
    await refusedByWebsite();
    await assert.rejects(
      telegram("fixture_grant_2").start(requestId, f.song),
      /study_lesson_channel_changed/,
    );
    f.advance(2000);
    const resumed = await telegram("fixture_grant_1").start(requestId, f.song);
    assert.equal(resumed.lessonId, saved.lesson_id);
    assert.equal(resumed.startedAt, startedAt);
    const binding = studyBinding(f.store, saved.lesson_id)!;
    assert.equal(binding.offer.speechChannel, "telegram-linked");
    assert.equal(binding.offer.authorizationId, row.authorization_id);
    assert.equal(binding.offer.telegramFence?.hash, state.telegram?.fenceHash);
    await refusedByWebsite();

    await assert.rejects(
      store.update(owner, (await store.byRequest(owner, requestId))!, {
        ...state,
        telegram: undefined,
      }),
      /study_lesson_channel_changed/,
    );
    allowed = false;
    await assert.rejects(
      telegram("fixture_grant_1").get(resumed.lessonId),
      /fixture_link_unavailable/,
    );
    assert.equal(f.counts().calls, 0);
  } finally {
    await f.dispose();
  }
});
