// Paper Patterns/States/PageStates: a list loads as rows with no words, a real
// fault has a red cross and Try again, nothing to show has a calm mark, and
// every button does something.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { CommunityProfilePage } from "../src/shell/profiles/pages.tsx";
import { YourSongsPage } from "../src/shell/reference/your-songs-page.tsx";
import { SongDetailScreen } from "../src/shell/song-detail-screen.tsx";
import { ErrorState } from "../src/ui/error-state.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

async function mount(view: () => unknown) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view as () => never, host);
  await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  flush();
  return host;
}

const mark = (root: ParentNode) =>
  root.querySelector("[data-status-glyph]")?.getAttribute("data-status-glyph");
const button = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button, a")].find((b) => b.textContent!.trim() === name) as
    | HTMLElement
    | undefined;

test("Your songs loads as rows under the search box", async () => {
  const host = await mount(() => <YourSongsPage songs={[]} state="loading" navigate={() => {}} />);
  expect(host.querySelectorAll("[data-list-skeleton-row]")).toHaveLength(5);
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Loading your songs");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Find a song"]')!.disabled).toBe(true);
});

test("Your songs that cannot be read has a red cross and a Try again that retries", async () => {
  const onRetry = vi.fn();
  const host = await mount(() => (
    <YourSongsPage songs={[]} state="unavailable" navigate={() => {}} onRetry={onRetry} />
  ));
  // Only the words are announced; the button stays outside.
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t load your songs");
  expect(mark(host)).toBe("failed");
  button(host, "Try again")!.click();
  expect(onRetry).toHaveBeenCalledTimes(1);
});

test("no songs yet is calm and still leads somewhere", async () => {
  const navigate = vi.fn();
  const host = await mount(() => <YourSongsPage songs={[]} navigate={navigate} />);
  expect(mark(host)).toBe("calm");
  expect(host.textContent).toContain("No songs yet");
  button(host, "Browse For You")!.click();
  expect(navigate).toHaveBeenCalledWith("/");
});

test("signed out has an amber mark and a Sign in that signs in", async () => {
  const onSignIn = vi.fn();
  const host = await mount(() => (
    <YourSongsPage songs={[]} state="signed-out" navigate={() => {}} onSignIn={onSignIn} />
  ));
  expect(mark(host)).toBe("recoverable");
  button(host, "Sign in")!.click();
  expect(onSignIn).toHaveBeenCalledTimes(1);
});

const postProps = { communityName: "Harbor Collective", onBack: () => {}, onOpenCommunity: () => {} };

test("a post loads as rows", async () => {
  const host = await mount(() => <SongDetailScreen {...postProps} loading />);
  expect(host.querySelector('[role="status"] h1')!.textContent).toBe("Loading song…");
  expect(host.querySelectorAll("[data-list-skeleton-row]")).toHaveLength(3);
});

test("a post that cannot be read has a red cross, Try again and a way home", async () => {
  const onRetry = vi.fn();
  const host = await mount(() => <SongDetailScreen {...postProps} error onRetry={onRetry} />);
  expect(host.querySelector('[role="alert"] h1')!.textContent).toBe("Couldn’t load this post");
  expect(mark(host)).toBe("failed");
  button(host, "Try again")!.click();
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(button(host, "Go home")!.getAttribute("href")).toBe("/#/community");
});

test("a post that is not there is calm and offers no retry", async () => {
  const host = await mount(() => <SongDetailScreen {...postProps} />);
  expect(host.querySelector("h1")!.textContent).toBe("This post is gone");
  expect(mark(host)).toBe("calm");
  expect(button(host, "Try again")).toBeUndefined();
});

test.each([
  ["a fault", { error: true }, "alert"],
  ["a whole page", { page: true }, "status"],
] as const)("%s announces its words once, with the button outside", async (_name, props, role) => {
  const host = await mount(() => (
    <ErrorState {...props} title="Heading" description="One line." primaryAction={{ label: "Try again" }} />
  ));
  const live = host.querySelectorAll('[role="alert"], [role="status"], [aria-live]');
  expect(live).toHaveLength(1);
  expect(live[0]!.getAttribute("role")).toBe(role);
  expect(live[0]!.textContent).toBe("HeadingOne line.");
});

test("a loading profile keeps its page heading, outside the live region", async () => {
  // Another person's profile with no answer yet.
  const integration = {
    client: () => undefined,
    controller: () => undefined,
    state: () => ({ view: { kind: "loading" } }),
  } as unknown as Parameters<typeof CommunityProfilePage>[0]["integration"];
  const host = await mount(() => (
    <CommunityProfilePage
      integration={integration}
      communityId="harbor"
      authorityKey="scope"
      authorId="someone"
      navigate={() => {}}
      signIn={async () => {}}
      logout={async () => {}}
      canSignIn
      canSignOut
    />
  ));
  const headings = [...host.querySelectorAll("h1")].filter((node) => node.textContent === "Loading profile");
  expect(headings).toHaveLength(1);
  expect(headings[0]!.closest('[role="status"]')).toBeNull();
});
