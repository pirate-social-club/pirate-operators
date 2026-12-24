// Actual source page lifetime with an explicitly unresolved in-memory HTTP port.
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { StudyPage } from "../src/study/page.tsx";

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <StudyPage
        account="fixture-account"
        postId="fixture-post"
        title="Fixture song"
        csrf="fixture-csrf"
        onExit={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  return { host, dispose };
}
test("the actual Study page starts loading after component construction", async () => {
  const transport = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", transport);
  const { host } = mount();
  await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
  expect(host.querySelector('[aria-label="Exit study"]')).not.toBeNull();
});
// Offline, the browser's own words must never reach the page: neither when the
// song cannot be read, nor when the song is there and the lesson cannot start.
test.each(["/api/study/song", "/api/study/lessons"])(
  "Study opened offline at %s says so in our words",
  async (down) => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.startsWith(down)) throw new TypeError("Failed to fetch");
      return Response.json(
        path === "/api/session"
          ? { mossAddress: "fixture-account", authorId: "0x1", csrf: "fixture-csrf" }
          : { chainId: 6343, postsContract: "0x1", communityId: "0x2", postId: "fixture-post", lyricRevision: 1 },
      );
    });
    const { host } = mount();
    await vi.waitFor(() => expect(host.textContent).toContain("Check your connection."));
    expect(host.textContent).toContain("Couldn’t load this lesson");
    expect(host.textContent).not.toContain("Failed to fetch");
  },
);
test("disposing Study before its first load never dispatches private HTTP", async () => {
  const transport = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", transport);
  const { dispose } = mount();
  dispose();
  disposers.pop();
  await Promise.resolve();
  expect(transport).not.toHaveBeenCalled();
});

test.each(["account", "postId", "lessonId"] as const)(
  "the actual page clears previous history actions on %s replacement",
  async (field) => {
    const transport = vi.fn<typeof fetch>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", transport);
    const [scope, setScope] = createSignal({
      account: "fixture-account",
      postId: "fixture-post",
      lessonId: "fixture-lesson",
    });
    let action: { download(): Promise<void> } | null = {
      download: async () => {
        throw new Error("old action must be cleared");
      },
    };
    const changes = vi.fn((value: { download(): Promise<void> } | null) => {
      action = value;
    });
    const host = document.createElement("div");
    document.body.append(host);
    const dispose = render(
      () => (
        <StudyPage
          {...scope()}
          title="Fixture song"
          csrf="fixture-csrf"
          onExit={() => {}}
          onLearningActions={changes}
        />
      ),
      host,
    );
    disposers.push(dispose);
    await vi.waitFor(() => expect(changes).toHaveBeenCalledWith(null));
    expect(action).toBeNull();
    changes.mockClear();
    setScope((value) => ({ ...value, [field]: `${value[field]}-replacement` }));
    await vi.waitFor(() => expect(changes).toHaveBeenCalledWith(null));
    expect(action).toBeNull();
    changes.mockClear();
    dispose();
    disposers.pop();
    expect(changes).toHaveBeenCalledWith(null);
  },
);
