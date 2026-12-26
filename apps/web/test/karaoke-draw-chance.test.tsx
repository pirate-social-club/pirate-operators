// Ways this can fail: a chance that is almost certain is still given as a number that
// nobody understands, 99 in 100 itself counts as less, or a smaller chance is hidden too.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const postId = "0x" + "a".repeat(64);
let stop = () => {};
afterEach(() => {
  stop();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

const song = {
  manifest: {
    schema: "pirate.community-post/4", postId, authorId: "0x" + "b".repeat(64), title: "Harbor Lights",
    language: "en", rating: "general", publishedAt: 1_700_000_000_000, media: [],
  },
  audioUrl: `/api/public/posts/${postId}/audio`,
  postUrl: "/#song-" + postId,
  transactionHash: "0x" + "c".repeat(64),
} as unknown as PublicSongView;

const press = (label: string) =>
  vi.waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    button!.click();
  });

test.each([
  ["999999", "1000000", undefined],
  ["99", "100", undefined],
  ["98", "100", "The song’s chance to win is 49 in 50."],
])("a draw with a chance of %s in %s", async (numerator, denominator, sentence) => {
  const root = document.createElement("div");
  document.body.append(root);
  const offer = {
    offerId: "group_song", postId, drawingId: "34933571", ticketCount: 0, mode: "quicknet-6343",
    opensAt: Date.now() - 60_000, cutoffAt: Date.now() + 3_600_000, chance: { numerator, denominator },
  };
  stop = render(
    () => (
      <CommunityPages
        view="song" hash={"#song-" + postId} name="Community" communityId="community"
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards
        offers={{ practiceOnly: true, offers: [offer] } as never}
        session={{ authorId: "0x" + "d".repeat(64) } as CommunitySessionView}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()}
        onNavigate={vi.fn()} onLearningLink={vi.fn()}
      />
    ),
    root,
  );
  await press("Rewards, 1 activity");
  await press("Lottery terms");
  const draw = await vi.waitFor(() => {
    const found = document.querySelector('section[aria-label="Karaoke draw"]');
    expect(found?.textContent).toContain("One shared chance per song per draw");
    return found!;
  });
  if (sentence) expect(draw.textContent).toContain(sentence);
  else expect(draw.textContent).not.toContain("chance to win");
  expect(draw.textContent).toContain("Use one wallet; a second wallet can’t claim another share.");
  expect(draw.textContent).not.toMatch(/Megapot|ticket|prize|deadline|30 days|[0-9]:[0-9]/i);
});

test("drawing rules advise one wallet in English and Arabic before singing", async () => {
  const en = "Use one wallet; a second wallet can’t claim another share.";
  const ar = "استخدم محفظة واحدة؛ لا يمكن لمحفظة ثانية المطالبة بحصة أخرى.";
  const mount = (mode: "quicknet-6343" | "megapot-ticket") => {
    stop();
    document.body.replaceChildren();
    const root = document.createElement("div");
    document.body.append(root);
    const offer = {
      offerId: "group_song", postId, drawingId: "34933571", ticketCount: 1, mode,
      opensAt: Date.now() - 60_000, cutoffAt: Date.now() + 3_600_000,
    };
    stop = render(
      () => (
        <CommunityPages
          view="song" hash={"#song-" + postId} name="Community" communityId="community"
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards
          offers={{ practiceOnly: true, offers: [offer] } as never}
          session={{ authorId: "0x" + "d".repeat(64) } as CommunitySessionView}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()}
          onNavigate={vi.fn()} onLearningLink={vi.fn()}
        />
      ),
      root,
    );
    return root;
  };

  // Megapot ticket terms in English.
  const enTicket = mount("megapot-ticket");
  await vi.waitFor(() =>
    expect(enTicket.querySelector("details")?.textContent).toContain(en),
  );

  // Both Karaoke draw and Megapot ticket terms in Arabic (RTL).
  history.replaceState(null, "", "/?lang=ar");
  const arTicket = mount("megapot-ticket");
  const arTicketNote = await vi.waitFor(() => {
    const found = arTicket.querySelector('details p[lang="ar"]');
    expect(found).not.toBeNull();
    return found!;
  });
  expect(arTicketNote.getAttribute("dir")).toBe("rtl");
  expect(arTicketNote.textContent).toBe(ar);

  mount("quicknet-6343");
  await press("Rewards, 1 activity");
  await press("Lottery terms");
  const arDrawNote = await vi.waitFor(() => {
    const found = document.querySelector('section[aria-label="Karaoke draw"] p[lang="ar"]');
    expect(found).not.toBeNull();
    return found!;
  });
  expect(arDrawNote.getAttribute("dir")).toBe("rtl");
  expect(arDrawNote.textContent).toBe(ar);
});
