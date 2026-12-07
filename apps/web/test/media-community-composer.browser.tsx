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
  const [allowsDerivatives, setAllowsDerivatives] = createSignal<
    boolean | null
  >(null);
  const catalog = policy === "pirate-owner-catalog/2026-11-13/1";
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
          allowsDerivatives,
          onAllowsDerivatives: setAllowsDerivatives,
          language: () => "en",
          issue: () =>
            catalog && allowsDerivatives() === null
              ? "Choose the required release settings"
              : "",
        }}
        songFlowRuntime={{
          get prepared() {
            return prepared();
          },
          retained: false,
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
  try {
    await settle();
    const next = button("Next");
    check(next, "source Song Next absent");
    next.click();
    await settle();
    check(
      root.textContent?.includes("Release policy") &&
        Number(prepareCalls) === 0,
      "uploaded before selecting release settings",
    );
    const checkbox = root.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    check(!checkbox, "unexpected release acknowledgement checkbox");
    check(
      !root.textContent?.includes(policy),
      "raw policy identifier leaked on Release policy step",
    );
    for (const path of ["/terms", "/privacy"])
      check(!root.querySelector(`a[href="${path}"]`), `unexpected in-flow ${path} link`);
    check(!root.querySelector('[aria-label="Declared release rating"]'), "unexpected age selector");
    check(
      !root.textContent?.includes("Collaborator credits and royalty splits are unavailable"),
      "permanent unsupported-feature copy remained on Release policy step",
    );
    if (catalog) {
      button("Next")!.click();
      await settle();
      check(
        Number(prepareCalls) === 0,
        "missing derivative choice started upload",
      );
      const deny = root.querySelector<HTMLInputElement>(
        'input[type="radio"][value="deny"]',
      );
      check(deny, "explicit derivative permission producer absent");
      deny.click();
      await settle();
      check(
        allowsDerivatives() === false,
        "denied derivative choice was not retained",
      );
    }
    button("Next")!.click();
    button("Next")!.click();
    await settle();
    check(
      Number(prepareCalls) === 1,
      "duplicate preparation escaped original advancing guard",
    );
    finish(false);
    await settle();
    check(
      root.textContent?.includes("Release policy"),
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
    if (catalog)
      check(
        root.textContent?.includes("Not allowed"),
        "review omitted the captured derivative decision",
      );
    const post = button("Post");
    check(post, "source Post action absent");
    post.click();
    check(posted === 1, "actual submit callback not used");
    return {
      cases: [
        "source step composition",
        "release choices before prepare",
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
