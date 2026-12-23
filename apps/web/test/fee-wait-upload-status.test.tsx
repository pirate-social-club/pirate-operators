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
              onRetry={() => {}}
            />
          </div>
          <div data-surface="posted">
            <PostedSong
              item={item()}
              onCheck={() => {}}
              onClose={() => {}}
              onDismiss={() => {}}
              onRetry={() => {}}
            />
          </div>
        </div>
      ),
      root,
    ),
  );

  await vi.waitFor(() => {
    const pendingStatus = root.querySelector('[data-surface="pending"] [role="status"]');
    const pendingBar = root.querySelector('[data-surface="pending"] [role="progressbar"]');
    const postedHeading = root.querySelector('[data-surface="posted"] h3');
    expect(pendingStatus?.textContent).toBe("Waiting for lower fees.");
    expect(pendingBar?.getAttribute("aria-valuetext")).toBe("Waiting for lower fees.");
    expect(postedHeading?.textContent).toBe("Waiting for lower fees.");
  });

  setItem(normalProcessingItem);

  await vi.waitFor(() => {
    const pendingStatusCleared = root.querySelector('[data-surface="pending"] [role="status"]');
    const pendingBarCleared = root.querySelector('[data-surface="pending"] [role="progressbar"]');
    const postedHeadingCleared = root.querySelector('[data-surface="posted"] h3');
    expect(pendingStatusCleared?.textContent).toBe("Publishing your song.");
    expect(pendingBarCleared?.getAttribute("aria-valuetext")).toBe("Publishing your song");
    expect(postedHeadingCleared?.textContent).toBe("Publishing your song");
  });

  const shows = (status: string, ariaValue: string, heading: string) =>
    vi.waitFor(() => {
      const pending = root.querySelector('[data-surface="pending"]');
      const posted = root.querySelector('[data-surface="posted"]');
      expect(pending?.querySelector('[role="status"]')?.textContent).toBe(status);
      expect(
        pending?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuetext"),
      ).toBe(ariaValue);
      expect(posted?.querySelector("h3")?.textContent).toBe(heading);
    });

  setItem({
    ...feeWaitItem,
    view: {
      status: "processing",
      submissionId,
      phase: "publish",
      reasonCode: "publication_publisher_balance_low",
    },
  });
  const funds = "Waiting for publishing funds.";
  await shows(funds, funds, funds);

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
  await shows(network, network, network);

  setItem(normalProcessingItem);
  await shows("Publishing your song.", "Publishing your song", "Publishing your song");

  // Both audio refusals name their reason on both surfaces and offer no retry.
  for (const [reasonCode, reason] of [
    ["recognition_music_match", "The audio matched an existing recording. Nothing was published."],
    ["recognition_original_unresolved", "We couldn’t check this song’s audio. Nothing was published."],
  ] as const) {
    setItem({ ...feeWaitItem, view: { status: "processing_failed", submissionId, reasonCode, retryable: false } });
    await vi.waitFor(() => {
      for (const surface of ["pending", "posted"]) {
        const element = root.querySelector(`[data-surface="${surface}"]`);
        expect(element?.textContent).toContain(reason);
        expect(element?.textContent).not.toMatch(/recognition_|try again/i);
      }
    });
  }
});
