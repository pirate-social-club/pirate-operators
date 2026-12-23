// Coordinator browser harness only. Drives the actual owned composition and
// copied original controller/steps; it does not pretend to be a release service.
import { render } from "@solidjs/web";
import { CommunitySongComposer } from "../src/media/community-ui/post-composer.tsx";
import { OWNER_RELEASE_POLICY } from "../src/media/community-contracts.ts";
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const settle = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
async function composerCase(root: HTMLElement, policy: string) {
  let posted = 0;
  const file = new File(["fixture"], "fixture.mp3", { type: "audio/mpeg" });
  const dispose = render(
    () => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        song={{
          title: "Fixture song",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => policy,
          issue: () => "",
        }}
        submit={{
          label: "Post",
          onSubmit: () => {
            posted++;
          },
        }}
      />
    ),
    root,
  );
  const button = (text: string) =>
    Array.from(root.querySelectorAll("button")).find(
      (value) => value.textContent?.trim() === text,
    );
  const noReleaseSettings = (where: string) => {
    const text = root.textContent ?? "";
    check(!text.includes(policy), `raw policy identifier leaked on ${where}`);
    check(!text.includes("Release policy"), `release policy shown on ${where}`);
    check(!/derivative|videos/i.test(text), `videos setting shown on ${where}`);
    check(
      !root.querySelector('input[type="checkbox"], input[type="radio"]'),
      `unexpected release choice on ${where}`,
    );
  };
  try {
    await settle();
    noReleaseSettings("Song");
    // One page and one button: nothing to advance to, nothing to review.
    check(!button("Next") && !button("Continue"), "a second step is offered");
    check(!root.textContent?.includes("Remix and sell"), "form claims unsupported licensing");
    check(!root.textContent?.includes("Declared rating"), "unexpected age on the form");
    check(!root.textContent?.includes("Language"), "the form asks for a language");
    for (const path of ["/terms", "/privacy"])
      check(!root.querySelector(`a[href="${path}"]`), `unexpected in-flow ${path} link`);
    const post = button("Post");
    check(post, "source Post action absent");
    post.click();
    check(posted === 1, "actual submit callback not used");
    return {
      cases: [
        "one-page composition",
        "no release settings or language",
        "Post submits",
      ],
      acceptance: "fixture UI only, no provider or publication",
    };
  } finally {
    dispose();
  }
}

export async function runCommunityComposerBrowserCase(root: HTMLElement) {
  const cases: string[] = [];
  for (const policy of [
    OWNER_RELEASE_POLICY,
    "pirate-owner-catalog/2026-11-13/1",
  ]) {
    const result = await composerCase(root, policy);
    cases.push(...result.cases.map((name) => `${policy}: ${name}`));
  }
  return { cases, acceptance: "fixture UI only, no provider or publication" };
}
