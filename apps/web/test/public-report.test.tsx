import { render, type JSX } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { publicReport } from "../../../packages/community/public-report.ts";
import { LiveWatchPage } from "../src/media/live-watch.tsx";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const destination = "https://reports.invalid/intake";
const dispose: Array<() => void> = [];
function mount(view: () => JSX.Element) {
  const root = document.createElement("div");
  document.body.append(root);
  dispose.push(render(view, root));
  return root;
}
afterEach(() => {
  dispose.splice(0).forEach((stop) => stop());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test("only explicit public HTTPS locations survive projection", () => {
  for (const value of [
    undefined, null, 1, {}, "", "/report", "//reports.invalid", "http://reports.invalid",
    "javascript:void(0)", "data:,test", "https:reports.invalid", "https:///reports.invalid",
    "https://@reports.invalid", "https://role:pass@reports.invalid", "https://bad..invalid",
    "https://club.7/report", "https://club.0x1/report", "https://reports.invalid:99999", "https://reports.invalid\\path", "https://reports.invalid/%3F",
    "https://reports.invalid/../other", "https://reports.invalid/;session=id",
    destination + "?", destination + "?id=1", destination + "#", destination + "#state",
    " " + destination, destination + "\n", destination + "/a b", destination + "x".repeat(2048),
  ]) expect(JSON.stringify(publicReport(value))).toBe("{}");
  expect(publicReport("https://club.77c/report")).toEqual({ reportUrl: "https://club.77c/report" });
  expect(publicReport("https://REPORTS.invalid")).toEqual({ reportUrl: "https://reports.invalid/" });
});

function checkLink(root: HTMLElement, shown: boolean) {
  const links = [...root.querySelectorAll("a")].filter((a) => a.textContent?.trim() === "Report");
  expect(links).toHaveLength(shown ? 1 : 0);
  if (shown) {
    expect(links[0]!.href).toBe(destination);
    expect(links[0]!.target).toBe("_blank");
    expect(links[0]!.rel).toBe("noopener noreferrer");
  }
}

for (const member of [false, true]) {
  test("About only offers a configured link, member=" + member, async () => {
    for (const reportUrl of [undefined, destination, destination + "?private"]) {
      const root = mount(() => (
        <CommunityPages
          view="community" hash="#/community" name="Community" communityId="community"
          description="About this community" reportUrl={reportUrl}
          feed={null} settling={false} busy={false} error={false} study={false}
          publisher={false} canSignIn rewards={false} offers={null}
          session={member ? {
            authenticated: true, authorId: "member", mossAddress: "0x" + "1".repeat(40),
            csrf: "", creator: null, pendingConnection: null, publicResults: "off", publisher: false,
          } : null}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()}
          onNavigate={vi.fn()} onLearningLink={vi.fn()}
        />
      ));
      await vi.waitFor(() =>
        expect(root.querySelector("[data-community-about]")).not.toBeNull(),
      );
      checkLink(root.querySelector<HTMLElement>("[data-community-about]")!, reportUrl === destination);
    }
  });
}

const postId = "0x" + "a".repeat(64);
for (const direct of [true, false]) {
  for (const reportUrl of [undefined, destination, destination + "#private"]) {
    test("watch direct=" + direct + " destination=" + reportUrl, async () => {
      const request = vi.fn(async () => Response.json({
        broadcast: { title: "Watch", state: "ended", replayUntilMs: 1, reportUrl },
      }));
      vi.stubGlobal("fetch", request);
      const root = mount(() => direct
        ? <LiveWatchPage slug="public-post" />
        : <LiveWatchPage postId={postId} />);
      await vi.waitFor(() => expect(root.textContent).toContain("This replay has ended"));
      expect(request).toHaveBeenCalledWith(
        direct ? "/api/public/live-post/public-post" : "/api/public/live/" + postId,
        expect.anything(),
      );
      // Two presses: the menu, then Report. Without a page for reports there is no empty menu.
      const more = root.querySelector<HTMLButtonElement>('button[aria-label="More options"]');
      expect(!!more).toBe(reportUrl === destination);
      more?.click();
      if (more) await vi.waitFor(() => expect(document.querySelector('a[target="_blank"]')).not.toBeNull());
      checkLink(document.body, reportUrl === destination);
    });
  }
}
