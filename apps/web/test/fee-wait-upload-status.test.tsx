import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PendingSongs } from "../src/media/reference/src/features/posts/song-submission/pending-songs.tsx";
import { PostedSong } from "../src/media/reference/src/features/posts/song-submission/posted-song.tsx";
import type { SongSubmissionItem } from "../src/media/reference/src/features/posts/song-submission/song-submission-store.tsx";

const disposers: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
        onchange: null,
      }) as MediaQueryList,
  );
});

afterEach(() => {
  while (disposers.length) disposers.pop()?.();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

test("PendingSongs and PostedSong render the exact fee-wait and funds-wait sentences and clear back to normal processing copy", async () => {
  const submissionId = "11111111-1111-4111-8111-111111111111";
  const feeWaitItem: SongSubmissionItem = {
    submissionId,
    accountId: "22222222-2222-4222-8222-222222222222",
    communityId: "0x" + "1".repeat(64),
    title: "Fee Wait Song",
    slow: false,
    rerunning: false,
    view: {
      status: "processing",
      submissionId,
      phase: "publish",
      reasonCode: "publication_fee_exceeds_cap",
    },
  };
  const normalProcessingItem: SongSubmissionItem = {
    ...feeWaitItem,
    view: {
      status: "processing",
      submissionId,
      phase: "publish",
    },
  };

  const [item, setItem] = createSignal<SongSubmissionItem>(feeWaitItem);
  const root = document.createElement("div");
  document.body.appendChild(root);
  disposers.push(
    render(
      () => (
        <div>
          <div data-surface="pending">
            <PendingSongs
              items={[item()]}
              onCheck={() => {}}
              onDismiss={() => {}}
            />
          </div>
          <div data-surface="posted">
            <PostedSong
              item={item()}
              onCheck={() => {}}
              onClose={() => {}}
              onDismiss={() => {}}
            />
          </div>
        </div>
      ),
      root,
    ),
  );

  const shows = (status: string, line: string) =>
    vi.waitFor(() => {
      const posted = root.querySelector('[data-surface="posted"]');
      expect(root.querySelector('[data-surface="pending"] [role="status"]')?.textContent).toBe(status);
      expect(posted?.querySelector("h2")?.textContent).toBe("Posting your song");
      expect(posted?.querySelector("h2 + *")?.textContent).toBe(line);
    });
  await shows("Waiting for lower fees.", "Waiting for lower fees.");
  setItem(normalProcessingItem);
  await shows("Posting your song.", "You can leave this page.");
  setItem({
    ...feeWaitItem,
    view: {
      status: "processing",
      submissionId,
      phase: "publish",
      reasonCode: "publication_publisher_balance_low",
    },
  });
  await shows("Waiting for funds to post.", "Waiting for funds to post.");

  setItem({
    ...feeWaitItem,
    view: {
      status: "processing",
      submissionId,
      phase: "analysis",
      reasonCode: "community_registration_confirming",
    },
  });
  const network = "Waiting for the network to confirm this new community.";
  await shows(network, network);

  setItem(normalProcessingItem);
  await shows("Posting your song.", "You can leave this page.");

  const steps = [
    { key: "checking", state: "done", startedAt: 1 },
    { key: "saving", state: "current", startedAt: 40_000 },
    { key: "registering", state: "current", startedAt: 40_000 },
    { key: "publishing", state: "todo", startedAt: null },
  ] as const;
  const report = (observedAt: number) => setItem({ ...normalProcessingItem,
    view: { status: "processing", submissionId, phase: "publish", observedAt, steps } });
  const card = root.querySelector("[data-pending-song]")!;
  report(50_000);
  await shows("Saving to Filebase (IPFS)", "You can leave this page.");
  const activeSteps = root.querySelectorAll('li[aria-current="step"]');
  expect(activeSteps).toHaveLength(2);
  expect(activeSteps[0]!.getAttribute("aria-label")).toBeNull();
  expect(activeSteps[0]!.textContent).toBe("Saving to Filebase (IPFS), In progress");
  expect(root.querySelector('[data-surface="posted"] [aria-busy="true"]')).toBeTruthy();
  expect(card.getAttribute("aria-busy")).toBe("true");
  report(83_000);
  await shows("Saving to Filebase (IPFS)", "This is taking longer than usual.");
  setItem({ ...feeWaitItem, view: { status: "processing", submissionId, phase: "publish",
    reasonCode: "publication_fee_exceeds_cap", observedAt: 120_000,
    steps: [{ key: "publishing", state: "waiting", startedAt: 60_000 }] } });
  await shows("Waiting for lower fees.", "Waiting for lower fees.");
  const waitingStep = root.querySelector('li[data-step-state="waiting"]');
  expect(waitingStep).toBeTruthy();
  expect(waitingStep!.getAttribute("aria-label")).toBeNull();
  expect(waitingStep!.textContent).toBe("Publishing, Waiting");
  expect(root.querySelector('[data-surface="posted"] [aria-busy="true"]')).toBeNull();
  expect(card.getAttribute("aria-busy")).toBe("false");

  // Both audio refusals name their reason on both surfaces and offer no retry.
  for (const [reasonCode, reason] of [
    ["recognition_music_match", "It matches an existing recording."],
    ["recognition_original_unresolved", "The audio check didn’t finish."],
  ] as const) {
    setItem({ ...feeWaitItem, view: { status: "processing_failed", submissionId, reasonCode, retryable: false } });
    await vi.waitFor(() => {
      expect(root.querySelector("ol")).toBeNull();
      for (const surface of ["pending", "posted"]) {
        const element = root.querySelector(`[data-surface="${surface}"]`);
        expect(element?.textContent).toContain(reason);
        expect(element?.textContent).not.toMatch(/recognition_|try again/i);
      }
    });
  }
});

test("PendingSongs and PostedSong keep Arabic waiting words when an answer has no steps", async () => {
  const before = `${location.pathname}${location.search}${location.hash}`;
  history.replaceState(null, "", "?lang=ar");
  try {
    const submissionId = "33333333-3333-4333-8333-333333333333";
    const base: SongSubmissionItem = {
      submissionId,
      accountId: "22222222-2222-4222-8222-222222222222",
      communityId: "0x" + "1".repeat(64),
      title: "Arabic Wait Song",
      slow: false,
      rerunning: false,
      view: {
        status: "reconciling",
        submissionId,
        resumable: false,
        reasonCode: null,
      },
    };
    const [item, setItem] = createSignal<SongSubmissionItem>(base);
    const root = document.createElement("div");
    document.body.appendChild(root);
    disposers.push(
      render(
        () => (
          <div>
            <div data-surface="pending">
              <PendingSongs
                items={[item()]}
                onCheck={() => {}}
                onDismiss={() => {}}
              />
            </div>
            <div data-surface="posted">
              <PostedSong
                item={item()}
                onCheck={() => {}}
                onClose={() => {}}
                onDismiss={() => {}}
              />
            </div>
          </div>
        ),
        root,
      ),
    );

    const shows = (status: string, line: string) =>
      vi.waitFor(() => {
        const pendingStatus = root.querySelector<HTMLElement>('[data-surface="pending"] [role="status"]');
        const postedHeading = root.querySelector<HTMLElement>('[data-surface="posted"] h2');
        const postedLine = root.querySelector<HTMLElement>('[data-surface="posted"] h2 + *');
        expect(pendingStatus?.textContent).toBe(status);
        expect([pendingStatus?.lang, pendingStatus?.dir]).toEqual(["ar", "rtl"]);
        expect(postedHeading?.textContent).toBe("جارٍ نشر أغنيتك");
        expect([postedHeading?.lang, postedHeading?.dir]).toEqual(["ar", "rtl"]);
        expect(postedLine?.textContent).toBe(line);
        expect([postedLine?.lang, postedLine?.dir]).toEqual(["ar", "rtl"]);
      });

    await shows("جارٍ نشر أغنيتك.", "يمكنك مغادرة هذه الصفحة.");
    const frame = root.querySelector<HTMLElement>('[data-surface="posted"] [data-post-page]');
    expect([frame?.lang, frame?.dir]).toEqual(["ar", "rtl"]);
    expect(frame?.querySelector("[data-posted-song-close]")?.getAttribute("aria-label")).toBe("إغلاق حالة الأغنية");

    setItem({ ...base, slow: true });
    await shows("جارٍ نشر أغنيتك.", "تعذّر الاتصال بالخادم. ما زلنا نحاول.");
    const slowLine = [...root.querySelectorAll<HTMLElement>('[data-surface="pending"] [role="status"]')]
      .find((element) => element.textContent?.includes("تعذّر الاتصال بالخادم. ما زلنا نحاول."));
    const slowText = slowLine?.firstElementChild as HTMLElement | null;
    expect([slowText?.lang, slowText?.dir]).toEqual(["ar", "rtl"]);

    setItem({
      ...base,
      view: {
        status: "processing",
        submissionId,
        phase: "publish",
        reasonCode: "publication_fee_exceeds_cap",
      },
    });
    await shows("بانتظار رسوم أقل.", "بانتظار رسوم أقل.");
  } finally {
    history.replaceState(null, "", before);
  }
});
