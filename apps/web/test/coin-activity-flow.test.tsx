// Post-activity community coin flows for Study, Karaoke, and Dance.
import { render, type JSX } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  CoinCompletionResult,
  CoinCompletionStatusResponse,
  CommunityCoinCapability,
} from "../src/api-contract.ts";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { KaraokePage } from "../src/karaoke/page.tsx";
import type {
  KaraokeAttemptView,
  OperatorKaraokePort,
} from "../src/karaoke/operator-karaoke-adapter.ts";
import {
  StudyCompletionFlow,
  type StudyCompletionTarget,
} from "../src/study/completion-flow.tsx";
import { resetSeenCoinRewardsForTest } from "../src/ui/coin-activity-flow.ts";
import { coinTomorrowTotal } from "../src/ui/coin-activity-reward.tsx";
import {
  captureFixture,
  mediaFixture,
  reviewFixture,
  sha,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const PICTURE_HASH = "a".repeat(64);
const ACCOUNT = "0x" + "1".repeat(40);
const COMMUNITY_ID = "0x" + "2".repeat(64);
const TICKET_ID = "0x" + "3".repeat(64);

const liveCoin: CommunityCoinCapability = {
  name: "Test Wave",
  symbol: "WAVE",
  pictureHash: PICTURE_HASH,
  dailyMin: 1_000,
  dailyMax: 2_000,
  streakEnabled: true,
};

const studyTarget: StudyCompletionTarget = {
  account: ACCOUNT,
  communityId: COMMUNITY_ID,
  postId: "post-1",
  lessonId: "lesson-1",
};

const studyResult = {
  kind: "complete" as const,
  correctCount: 7,
  totalCount: 8,
  scorePercent: 88,
};

const disposers: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  resetSeenCoinRewardsForTest();
  history.replaceState(null, "", "/");
});

function mount(ui: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(ui, host));
  return host;
}

async function flushUi(turns = 6) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function press(host: HTMLElement, label: string) {
  const button = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );
  expect(button, `Expected button "${label}"`).toBeDefined();
  button!.click();
}

function sampleResult(
  overrides: Partial<CoinCompletionResult> = {},
): CoinCompletionResult {
  return {
    day: 5,
    first: true,
    coins: 1_500,
    bonus: 0,
    total: 1_500,
    streak: 6,
    tomorrow: 1_600,
    nextBonus: { day: 7, coins: 5_000 },
    empty: false,
    week: [true, true, true, true, true, true, false],
    coin: {
      name: "Test Wave",
      symbol: "WAVE",
      pictureHash: PICTURE_HASH,
    },
    ...overrides,
  };
}

function stubCoinFetch(
  response: CoinCompletionStatusResponse | (() => Promise<Response>),
) {
  return vi.fn<typeof fetch>(async () => {
    if (typeof response === "function") return response();
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

test("coinTomorrowTotal adds nextBonus only when nextBonus.day === streak + 1", () => {
  expect(
    coinTomorrowTotal({
      streak: 1,
      tomorrow: 1_100,
      nextBonus: { day: 7, coins: 5_000 },
    }),
  ).toBe(1_100);
  expect(
    coinTomorrowTotal({
      streak: 6,
      tomorrow: 1_600,
      nextBonus: { day: 7, coins: 5_000 },
    }),
  ).toBe(6_600);
  expect(
    coinTomorrowTotal({
      streak: 7,
      tomorrow: 1_700,
      nextBonus: { day: 30, coins: 20_000 },
    }),
  ).toBe(1_700);
  expect(
    coinTomorrowTotal({
      streak: 29,
      tomorrow: 2_000,
      nextBonus: { day: 30, coins: 20_000 },
    }),
  ).toBe(22_000);
  expect(
    coinTomorrowTotal({
      streak: 1,
      tomorrow: 1_000,
      nextBonus: null,
    }),
  ).toBe(1_000);
});

test("Study flow runs Result -> Streak -> Coins (including day 7 bonus in Tomorrow) and deduplicates repeats", async () => {
  const fetcher = stubCoinFetch({
    status: "confirmed",
    result: sampleResult(),
  });
  const onExit = vi.fn();
  const onStudyAgain = vi.fn();

  const host = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={fetcher}
      onExit={onExit}
      onStudyAgain={onStudyAgain}
      result={studyResult}
      target={studyTarget}
    />
  ));
  await flushUi();

  expect(fetcher).toHaveBeenCalledOnce();
  expect(String(fetcher.mock.calls[0]?.[0])).toBe(
    "/api/coin/completion?activity=study&id=lesson-1",
  );
  expect(host.textContent).toContain("88%");

  press(host, "Continue");
  await flushUi();
  expect(onExit).not.toHaveBeenCalled();
  expect(host.textContent).toContain("6");
  expect(host.textContent).toContain("day streak");
  expect(host.textContent).toContain("Day 7: 5k $WAVE");

  press(host, "Continue");
  await flushUi();
  expect(host.textContent).toContain("1,500");
  expect(host.textContent).toContain("$WAVE earned");
  expect(host.textContent).toContain("Tomorrow: 6,600");
  expect(host.querySelector("img")?.getAttribute("src")).toBe(
    `/api/coin/picture/${PICTURE_HASH}`,
  );
  expect(host.textContent).toContain("Study again");

  press(host, "Done");
  expect(onExit).toHaveBeenCalledOnce();

  // Reopening the same completed lesson in this session does not re-show Streak/Coins.
  const fetcher2 = stubCoinFetch({
    status: "confirmed",
    result: sampleResult(),
  });
  const onExit2 = vi.fn();
  const host2 = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={fetcher2}
      onExit={onExit2}
      result={studyResult}
      target={studyTarget}
    />
  ));
  await flushUi();
  expect(fetcher2).not.toHaveBeenCalled();
  press(host2, "Continue");
  expect(onExit2).toHaveBeenCalledOnce();
});

test("Study flow handles day 7 bonus, zero coins left, second activity today, timeout, streaks off, and no-coin site", async () => {
  // 1. Day 7 bonus pill
  const bonusHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({
        status: "confirmed",
        result: sampleResult({
          streak: 7,
          coins: 1_600,
          bonus: 5_000,
          total: 6_600,
          tomorrow: 1_700,
          nextBonus: { day: 30, coins: 20_000 },
        }),
      })}
      onExit={vi.fn()}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-day7" }}
    />
  ));
  await flushUi();
  press(bonusHost, "Continue");
  await flushUi();
  expect(bonusHost.textContent).toContain("+5k $WAVE");
  press(bonusHost, "Continue");
  await flushUi();
  expect(bonusHost.textContent).toContain("6,600");
  expect(bonusHost.textContent).toContain("Tomorrow: 1,700");

  // 2. Zero coins left today: streak continues, no-coins-left screen appears.
  const emptyHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({
        status: "confirmed",
        result: sampleResult({
          coins: 0,
          bonus: 0,
          total: 0,
          empty: true,
        }),
      })}
      onExit={vi.fn()}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-empty" }}
    />
  ));
  await flushUi();
  press(emptyHost, "Continue");
  await flushUi();
  expect(emptyHost.textContent).toContain("day streak");
  press(emptyHost, "Continue");
  await flushUi();
  expect(emptyHost.textContent).toContain("No coins left today");
  expect(emptyHost.textContent).toContain("Your streak goes on.");

  // 3. Second activity today: quiet note + Done button, exits directly.
  const secondExit = vi.fn();
  const secondHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({
        status: "confirmed",
        result: sampleResult({ first: false, coins: 0, total: 0 }),
      })}
      onExit={secondExit}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-second" }}
    />
  ));
  await flushUi();
  expect(secondHost.textContent).toContain(
    "You already earned today’s $WAVE.",
  );
  press(secondHost, "Done");
  expect(secondExit).toHaveBeenCalledOnce();

  // 4. Timeout / service down: neutral note (never promises coins), exits directly on Continue.
  const pendingExit = vi.fn();
  const pendingHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({ status: "pending" })}
      onExit={pendingExit}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-pending" }}
    />
  ));
  await flushUi();
  expect(pendingHost.textContent).toContain(
    "Couldn’t check today’s $WAVE right now.",
  );
  expect(pendingHost.textContent).not.toContain("on the way");
  press(pendingHost, "Continue");
  expect(pendingExit).toHaveBeenCalledOnce();

  // 5. Streaks disabled: skips Streak screen straight to Coins.
  const noStreakHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={{ ...liveCoin, streakEnabled: false }}
      coinFetcher={stubCoinFetch({
        status: "confirmed",
        result: sampleResult({
          streak: 1,
          coins: 1_000,
          total: 1_000,
          tomorrow: 1_000,
          nextBonus: null,
        }),
      })}
      onExit={vi.fn()}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-nostreak" }}
    />
  ));
  await flushUi();
  press(noStreakHost, "Continue");
  await flushUi();
  expect(noStreakHost.textContent).toContain("1,000");
  expect(noStreakHost.textContent).toContain("$WAVE earned");

  // 6. No-coin site: zero network requests.
  const idleFetch = stubCoinFetch({ status: "none" });
  const noCoinExit = vi.fn();
  const noCoinHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={null}
      coinFetcher={idleFetch}
      onExit={noCoinExit}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-nocoin" }}
    />
  ));
  await flushUi();
  expect(idleFetch).not.toHaveBeenCalled();
  press(noCoinHost, "Continue");
  expect(noCoinExit).toHaveBeenCalledOnce();
});

test("Arabic ?lang=ar renders RTL Streak, Coins, and already-earned notes", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const host = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({
        status: "confirmed",
        result: sampleResult({ streak: 3, tomorrow: 1_300 }),
      })}
      onExit={vi.fn()}
      onStudyAgain={vi.fn()}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-ar" }}
    />
  ));
  await flushUi();
  press(host, "Continue");
  await flushUi();
  expect(host.querySelector('[dir="rtl"][lang="ar"]')).not.toBeNull();
  expect(host.textContent).toContain("أيام متتالية");

  press(host, "متابعة");
  await flushUi();
  expect(host.textContent).toContain("مكتسبة");
  expect(host.textContent).toContain("ادرس مجدداً");
  expect(host.textContent).toContain("تم");

  // Arabic timeout note is neutral and never promises coins.
  const arPendingHost = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({ status: "pending" })}
      onExit={vi.fn()}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-ar-pending" }}
    />
  ));
  await flushUi();
  expect(arPendingHost.textContent).toContain("تعذّر التحقّق من");
  expect(arPendingHost.textContent).not.toContain("في الطريق");
});

test("Karaoke completed take advances Result -> Streak -> Coins with Sing again, while abandoned takes skip coin lookup", async () => {
  const coinFetch = stubCoinFetch({
    status: "confirmed",
    result: sampleResult({ streak: 2, coins: 1_100, total: 1_100, tomorrow: 1_200 }),
  });
  let attemptCount = 0;
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song: async () => ({
      lines: [
        {
          lineId: "l1",
          ordinal: 0,
          text: "Hello",
          startMs: 0,
          endMs: 1000,
          words: [{ text: "Hello", startMs: 0, endMs: 1000 }],
        },
      ],
      segments: [{ segmentId: "s1", startMs: 0, endMs: 1000 }],
    }),
    attempt: async (): Promise<KaraokeAttemptView> => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return {
          state: "open",
          ticket: { body: { ticketId: TICKET_ID } },
          socketUrl: "wss://example.invalid/ws",
          proof: "proof",
          elapsedMs: null,
        };
      }
      return {
        state: "finished",
        result: {
          body: {
            ticketId: TICKET_ID,
            status: "completed",
            summary: { scoreBps: 8500 },
            lines: [{ status: "assessed", scoreBps: 8500 }],
            linesTotal: 1,
            unmeasuredCount: 0,
            presentation: {
              finalScore: 0.85,
              lyricsScore: 0.9,
              timingScore: 0.8,
              timingTrend: "on_time",
              scoredLineCount: 1,
              uncertainLineCount: 0,
              bestCombo: 1,
            },
          },
        },
        record: {
          consented: true,
          consent: null,
          publication: { state: "pending" },
        },
      };
    },
    ticket: async () => {
      throw new Error("unexpected ticket");
    },
    request: async () => {
      throw new Error("unexpected request");
    },
    dispose: () => {},
  };

  let triggerFinish: (() => void) | undefined;
  const onExit = vi.fn();
  const host = mount(() => (
    <KaraokePage
      account={ACCOUNT}
      coin={liveCoin}
      coinFetcher={coinFetch}
      communityId={COMMUNITY_ID}
      createCapture={((opts: { onMessage: (msg: { type: string; code?: string }) => void }) => {
        triggerFinish = () =>
          opts.onMessage({ type: "error", code: "attempt_closed" });
        return {
          state: () => ({ status: "active" }),
          readyFor: () => true,
          playbackInterrupted: () => false,
          controls: {
            start: async () => {},
            abort: () => {},
            reconnect: () => false,
            send: () => true,
            attachPlaybackElement: () => {},
            resumePlayback: async () => true,
            noteTime: () => {},
            notePlay: () => {},
            notePause: () => {},
            noteSeek: () => {},
            noteFinish: async () => {},
          },
        };
      }) as never}
      csrf="csrf-1"
      onExit={onExit}
      port={port}
      postId="post-1"
      serviceMode="internal"
      signInPermission
      title="Test Song"
    />
  ));
  await flushUi(10);
  triggerFinish?.();
  await flushUi(12);

  expect(coinFetch).toHaveBeenCalledOnce();
  expect(String(coinFetch.mock.calls[0]?.[0])).toBe(
    `/api/coin/completion?activity=karaoke&id=${TICKET_ID}`,
  );

  press(host, "Continue");
  await flushUi();
  expect(host.textContent).toContain("2");
  expect(host.textContent).toContain("day streak");

  press(host, "Continue");
  await flushUi();
  expect(host.textContent).toContain("1,100");
  expect(host.textContent).toContain("Sing again");

  press(host, "Done");
  expect(onExit).toHaveBeenCalledOnce();
});

test("Dance fresh submission advances Submitted -> Streak -> Coins without an again button, while reopened reviews skip coin lookup", async () => {
  const fixture = simulatedSource();
  Object.assign(fixture.c, captureFixture(Date.now()));
  fixture.setStatus(mediaFixture(fixture.c));
  const submittedReview = reviewFixture(fixture.c);
  fixture.setReview(submittedReview);
  await fixture.seed({
    upload: {
      requestId: "SIMULATED_original_media",
      recordingSha256: sha(16),
      bytes: 4,
      mediaId: "media",
      put: "acknowledged",
      status: null,
    },
  });

  const freshFetch = stubCoinFetch({
    status: "confirmed",
    result: sampleResult({ streak: 1, coins: 1_000, total: 1_000, tomorrow: 1_100 }),
  });
  const onBack = vi.fn();
  const host = mount(() => (
    <DanceReviewPage
      coin={liveCoin}
      coinAccount={ACCOUNT}
      coinFetcher={freshFetch}
      onAccessLost={vi.fn()}
      onBack={onBack}
      songLabel="Test Song"
      source={{ ...fixture.ports, nowMs: Date.now }}
    />
  ));
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === "Submit for review",
    );
    expect(btn?.disabled).toBe(false);
  });
  expect(freshFetch).not.toHaveBeenCalled();

  press(host, "Submit for review");
  await vi.waitFor(() => expect(host.textContent).toContain("Submitted"));
  await vi.waitFor(() => expect(freshFetch).toHaveBeenCalledOnce());
  expect(String(freshFetch.mock.calls[0]?.[0])).toBe(
    `/api/coin/completion?activity=dance&id=${encodeURIComponent(submittedReview.receipt.submissionId)}`,
  );

  press(host, "Done");
  await flushUi();
  expect(onBack).not.toHaveBeenCalled();
  expect(host.textContent).toContain("day streak");

  press(host, "Continue");
  await flushUi();
  expect(host.textContent).toContain("1,000");
  expect(host.textContent).toContain("$WAVE earned");
  expect(host.textContent).not.toContain("Study again");
  expect(host.textContent).not.toContain("Sing again");

  press(host, "Done");
  expect(onBack).toHaveBeenCalledOnce();

  // Reopened review (reviewId provided) does NOT re-trigger coin flow.
  const reopenedFetch = stubCoinFetch({
    status: "confirmed",
    result: sampleResult(),
  });
  mount(() => (
    <DanceReviewPage
      coin={liveCoin}
      coinAccount={ACCOUNT}
      coinFetcher={reopenedFetch}
      onAccessLost={vi.fn()}
      onBack={vi.fn()}
      reviewId={submittedReview.reviewId}
      songLabel="Test Song"
      source={{ ...fixture.ports, nowMs: Date.now }}
    />
  ));
  await flushUi(10);
  expect(reopenedFetch).not.toHaveBeenCalled();
});

test("closed return day keeps streak and shows 'Coins start again tomorrow.' in English and Arabic", async () => {
  const closedResult = sampleResult({
    coins: 0,
    bonus: 0,
    total: 0,
    empty: false,
    closed: true,
    streak: 4,
  });

  // English
  {
    const fetchStub = stubCoinFetch({
      status: "confirmed",
      result: closedResult,
    });
    const host = mount(() => (
      <StudyCompletionFlow
        capability={{ state: "unavailable", reason: "none" }}
        coin={liveCoin}
        coinFetcher={fetchStub}
        onExit={vi.fn()}
        result={studyResult}
        target={{ ...studyTarget, lessonId: "lesson-closed-en" }}
      />
    ));
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledOnce());
    await flushUi();
    press(host, "Continue");
    await flushUi();
    expect(host.textContent).toContain("4");
    expect(host.textContent).toContain("day streak");
    press(host, "Continue");
    await flushUi();
    expect(host.textContent).toContain("Coins start again tomorrow.");
    expect(host.textContent).toContain("Your streak goes on.");
    expect(host.textContent).not.toContain("No coins left today");
    expect(host.textContent).not.toContain("Tomorrow:");
  }

  resetSeenCoinRewardsForTest();
  document.body.replaceChildren();

  const repeat = mount(() => (
    <StudyCompletionFlow
      capability={{ state: "unavailable", reason: "none" }}
      coin={liveCoin}
      coinFetcher={stubCoinFetch({
        status: "confirmed",
        result: { ...closedResult, first: false },
      })}
      onExit={vi.fn()}
      result={studyResult}
      target={{ ...studyTarget, lessonId: "lesson-closed-repeat" }}
    />
  ));
  await flushUi();
  expect(repeat.textContent).toContain("Coins start again tomorrow.");
  expect(repeat.textContent).not.toContain("already earned");
  resetSeenCoinRewardsForTest();
  document.body.replaceChildren();

  // Arabic
  {
    history.replaceState(null, "", "/?lang=ar");
    const fetchStub = stubCoinFetch({
      status: "confirmed",
      result: closedResult,
    });
    const host = mount(() => (
      <StudyCompletionFlow
        capability={{ state: "unavailable", reason: "none" }}
        coin={liveCoin}
        coinFetcher={fetchStub}
        onExit={vi.fn()}
        result={studyResult}
        target={{ ...studyTarget, lessonId: "lesson-closed-ar" }}
      />
    ));
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledOnce());
    await flushUi();
    press(host, "Continue");
    await flushUi();
    expect(host.querySelector('[dir="rtl"][lang="ar"]')).not.toBeNull();
    expect(host.textContent).toContain("4");
    press(host, "متابعة");
    await flushUi();
    expect(host.textContent).toContain("تبدأ العملات مجدداً غداً.");
    expect(host.textContent).toContain("سلسلتك مستمرة.");
    expect(host.textContent).not.toContain("لم تبقَ عملات لليوم");
  }
});
