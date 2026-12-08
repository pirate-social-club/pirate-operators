// Coordinator browser harness only. Drives the actual owned composition and
// copied original controller/steps; it does not pretend to be a release service.
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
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
  let prepareCalls = 0,
    posted = 0,
    finish!: (value: boolean) => void;
  const [prepared, setPrepared] = createSignal(false);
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
          language: () => "en",
          issue: () => "",
        }}
        songFlowRuntime={{
          get prepared() {
            return prepared();
          },
          get retained() {
            return prepared();
          },
          locked: false,
          prepare: async () => {
            prepareCalls++;
            return new Promise<boolean>((resolve) => {
              finish = (value) => {
                setPrepared(value);
                resolve(value);
              };
            });
          },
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
    const next = button("Next");
    check(next, "source Song Next absent");
    // Song's Next uploads straight away; there is no release-settings step.
    next.click();
    button("Next")?.click();
    await settle();
    check(
      Number(prepareCalls) === 1,
      "duplicate preparation escaped original advancing guard",
    );
    finish(false);
    await settle();
    check(
      button("Next") && !button("Post"),
      "failed prepare advanced",
    );
    button("Next")!.click();
    await settle();
    finish(true);
    await settle();
    check(
      root.textContent?.includes("Review") &&
        !root.textContent?.includes("Remix and sell"),
      "backend review claims unsupported licensing",
    );
    check(!root.textContent?.includes("Declared rating"), "unexpected age on Review");
    for (const path of ["/terms", "/privacy"])
      check(!root.querySelector(`a[href="${path}"]`), `unexpected in-flow ${path} link`);
    noReleaseSettings("Review");
    check(!button("Change"), "uploaded draft offered Change on fixed fields");
    check(root.textContent?.includes("English"), "review omitted the language");
    const post = button("Post");
    check(post, "source Post action absent");
    post.click();
    check(posted === 1, "actual submit callback not used");
    return {
      cases: [
        "source step composition",
        "Song uploads with no release-settings step",
        "same-call duplicate guard",
        "failed prepare stays",
        "prepared review submits",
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
