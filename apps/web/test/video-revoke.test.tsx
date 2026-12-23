import { createSignal, For } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { PublicVideoFeedSection } from "../src/media/public-video-feed-section.tsx";
import { createPostProjector } from "../src/shell/decentralized-adapter.ts";
import type { ShellPublicVideo } from "../src/shell/interfaces.ts";
import { CommunityPostCard } from "../src/shell/reference/community-post-card.tsx";
import type { VideoModerationSession } from "../src/media/video-moderation.tsx";

const communityId = "0x" + "1".repeat(64);
const controllerWallet = "0x" + "A".repeat(40);
const memberWallet = "0x" + "B".repeat(40);
const video1 = {
  id: "11111111-1111-4111-8111-111111111111",
  songKey: "0x" + "2".repeat(64),
  songRevision: 1,
  title: "Harbor Signal",
  readyAt: 1796582400000,
  playbackUrl: "/api/media/11111111-1111-4111-8111-111111111111/playback",
  durationMs: 4000,
};
const video2 = {
  id: "22222222-2222-4222-8222-222222222222",
  songKey: "0x" + "3".repeat(64),
  songRevision: 1,
  title: "Low Tide",
  readyAt: 1796582399000,
  playbackUrl: "/api/media/22222222-2222-4222-8222-222222222222/playback",
  durationMs: 5000,
};
const validConfig = {
  schema: "pirate.community-config/4",
  communityId,
  app: { origin: location.origin },
  controller: controllerWallet.toLowerCase(),
};

function pendingResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// The menu scrolls to its trigger, which jsdom cannot.
Element.prototype.scrollIntoView ??= () => {};

let dispose: () => void;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mountSection(options: {
  session?: VideoModerationSession | null;
  config?: () => Response | Promise<Response>;
  items?: (typeof video1)[];
  revoke?: (id: string, init?: RequestInit) => Response | Promise<Response>;
} = {}) {
  const defaultSession: VideoModerationSession = {
    communityId,
    mossAddress: controllerWallet,
    csrf: "csrf-controller-1",
    authorityKey: `${communityId}:controller:csrf-controller-1`,
  };
  const [session, setSession] = createSignal<VideoModerationSession | null>(
    options.session === undefined ? defaultSession : options.session,
  );
  const [refreshKey, setRefreshKey] = createSignal(0);
  const state = {
    items: [...(options.items ?? [video1, video2])],
    feedReads: 0,
    feedSignals: [] as (AbortSignal | null | undefined)[],
    revokes: [] as { url: string; init?: RequestInit }[],
  };
  const onRevoked = vi.fn();
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "/.well-known/pirate-community.json") {
      return options.config ? options.config() : Response.json(validConfig);
    }
    if (url === "/api/media/feed") {
      state.feedReads++;
      state.feedSignals.push(init?.signal);
      return Response.json({
        version: MEDIA_VERSION,
        items: state.items,
        cursor: null,
      });
    }
    const revokeMatch = /^\/api\/media\/([a-f0-9-]{36})\/revoke$/.exec(url);
    if (revokeMatch && init?.method === "POST") {
      state.revokes.push({ url, init });
      if (options.revoke) return options.revoke(revokeMatch[1]!, init);
      state.items = state.items.filter((v) => v.id !== revokeMatch[1]);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  };
  const host = document.createElement("div");
  document.body.append(host);
  const [videos, setVideos] = createSignal<readonly ShellPublicVideo[] | undefined>(
    undefined,
    { ownedWrite: true },
  );
  const project = createPostProjector();
  const posts = () => project({ schema: "pirate.community-feed/1", communityId, posts: [] }, undefined, videos());
  dispose = render(
    () => (
      <>
        <PublicVideoFeedSection
          refreshKey={refreshKey()}
          moderation={session()}
          onRevoked={onRevoked}
          onVideos={setVideos}
          transport={transport}
        />
        <For each={posts()}>
          {(post) => <CommunityPostCard post={post} menuActions={post.menuActions} />}
        </For>
      </>
    ),
    host,
  );
  const buttons = (label: string) =>
    [...document.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === label,
    );
  const findButton = async (label: string, index = 0) => {
    await vi.waitFor(() => expect(buttons(label)[index], label).toBeDefined());
    return buttons(label)[index]!;
  };
  // Removal is in each post's own menu, which only the owner has.
  const menus = () => [
    ...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Post options"]'),
  ];
  const askToRemove = async (index: number) => {
    await vi.waitFor(() => expect(menus()[index]).toBeDefined());
    const key = (target: Element, name: string) => {
      for (const type of ["keydown", "keyup"])
        target.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true }));
    };
    menus()[index]!.focus();
    key(menus()[index]!, "ArrowDown");
    await vi.waitFor(() =>
      expect(document.querySelector('[role="menuitem"]')?.textContent?.trim()).toBe("Remove video"),
    );
    // The menu takes the focus after its next paint.
    await new Promise((settled) => setTimeout(settled, 100));
    key(document.activeElement!, "Enter");
  };
  return {
    menus,
    askToRemove,
    host,
    state,
    onRevoked,
    setSession,
    bumpRefresh: () => setRefreshKey((v) => v + 1),
    buttons,
    findButton,
  };
}

test.each([
  { label: "signed out", session: null },
  {
    label: "non-controller wallet",
    session: {
      communityId,
      mossAddress: memberWallet,
      csrf: "csrf-member",
      authorityKey: `${communityId}:member:csrf-member`,
    },
  },
  {
    label: "mismatched communityId",
    config: () => Response.json({ ...validConfig, communityId: "0x" + "9".repeat(64) }),
  },
  {
    label: "mismatched origin",
    config: () => Response.json({ ...validConfig, app: { origin: "https://other.invalid" } }),
  },
  {
    label: "unknown config schema",
    config: () => Response.json({ ...validConfig, schema: "pirate.community-config/99" }),
  },
  {
    label: "failed config fetch",
    config: () => new Response(null, { status: 503 }),
  },
])(
  "hides revoke controls outside verified controller authority ($label)",
  async (options) => {
    const { host, state, menus } = mountSection(options);
    await vi.waitFor(() =>
      expect(host.querySelector(`[data-media-post="${video1.id}"]`)).toBeTruthy(),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(menus()).toHaveLength(0);
    expect(state.revokes).toHaveLength(0);
  },
);

test("cancel preserves video without posting, and double-clicking confirm sends one 204 revoke and refreshes", async () => {
  const ack = pendingResponse();
  let resolveDone = false;
  const { host, state, onRevoked, findButton, buttons, askToRemove } = mountSection({
    revoke: (id) => {
      if (!resolveDone) {
        resolveDone = true;
        return ack.promise.then((res) => {
          state.items = state.items.filter((v) => v.id !== id);
          return res;
        });
      }
      return new Response(null, { status: 204 });
    },
  });
  await askToRemove(0);
  const confirm = await findButton("Confirm removal");
  expect(document.body.textContent).toContain("Harbor Signal");
  expect(document.body.textContent).toMatch(/disappear|no longer/i);
  (await findButton("Cancel")).click();
  await vi.waitFor(() => expect(buttons("Confirm removal")).toHaveLength(0));
  expect(state.revokes).toHaveLength(0);

  await askToRemove(0);
  const confirm2 = await findButton("Confirm removal");
  confirm2.click();
  confirm2.click();
  expect(state.revokes).toHaveLength(1);
  expect(state.revokes[0]!.url).toBe(`/api/media/${video1.id}/revoke`);
  expect(state.revokes[0]!.init?.method).toBe("POST");
  expect(state.revokes[0]!.init?.credentials).toBe("same-origin");
  expect(state.revokes[0]!.init?.redirect).toBe("error");
  expect(new Headers(state.revokes[0]!.init?.headers).get("x-csrf-token")).toBe(
    "csrf-controller-1",
  );
  ack.resolve(new Response(null, { status: 204 }));
  await vi.waitFor(() => expect(onRevoked).toHaveBeenCalledWith(video1.id));
  await vi.waitFor(() =>
    expect(host.querySelector(`[data-media-post="${video1.id}"]`)).toBeNull(),
  );
  expect(host.querySelector(`[data-media-post="${video2.id}"]`)).toBeTruthy();
  expect(state.feedReads).toBeGreaterThanOrEqual(2);
});

test("403 while still controller reports safe ownership-boundary error and keeps controls", async () => {
  const { host, state, onRevoked, findButton, menus, askToRemove } = mountSection({
    revoke: () =>
      Response.json({ error: "media_review_forbidden" }, { status: 403 }),
  });
  await askToRemove(0);
  (await findButton("Confirm removal")).click();
  await vi.waitFor(() => {
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/another member/i);
    expect(alert?.textContent).not.toContain("media_review_forbidden");
  });
  expect(onRevoked).not.toHaveBeenCalled();
  expect(host.querySelector(`[data-media-post="${video1.id}"]`)).toBeTruthy();
  (await findButton("Cancel")).click();
  await vi.waitFor(() => expect(menus()).toHaveLength(2));
  expect(state.revokes).toHaveLength(1);
});

test("403 csrf_required and non-review 403 while still controller avoid ownership-boundary copy", async () => {
  let attempt = 0;
  const { host, state, onRevoked, findButton, askToRemove } = mountSection({
    revoke: () => {
      attempt++;
      if (attempt === 1) {
        return Response.json({ error: "csrf_required" }, { status: 403 });
      }
      return Response.json({ error: "media_origin_forbidden" }, { status: 403 });
    },
  });
  await askToRemove(0);
  (await findButton("Confirm removal")).click();
  await vi.waitFor(() => {
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/this changed/i);
    expect(alert?.textContent).not.toMatch(/another member/i);
    expect(alert?.textContent).not.toContain("csrf_required");
  });
  (await findButton("Confirm removal")).click();
  await vi.waitFor(() => {
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/that didn.?t work/i);
    expect(alert?.textContent).not.toMatch(/this changed/i);
    expect(alert?.textContent).not.toMatch(/another member/i);
    expect(alert?.textContent).not.toContain("media_origin_forbidden");
  });
  expect(onRevoked).not.toHaveBeenCalled();
  expect(host.querySelector(`[data-media-post="${video1.id}"]`)).toBeTruthy();
  expect(state.revokes).toHaveLength(2);
});

test("403 after controller loss or 401 hides revoke controls and closes confirmation", async () => {
  let controllerActive = true;
  const { host, onRevoked, findButton, buttons, menus, askToRemove } = mountSection({
    config: () =>
      Response.json({
        ...validConfig,
        controller: controllerActive
          ? controllerWallet.toLowerCase()
          : memberWallet.toLowerCase(),
      }),
    revoke: () =>
      Response.json({ error: "media_review_forbidden" }, { status: 403 }),
  });
  await askToRemove(0);
  await findButton("Confirm removal");
  controllerActive = false;
  (await findButton("Confirm removal")).click();
  await vi.waitFor(() => expect(buttons("Confirm removal")).toHaveLength(0));
  expect(menus()).toHaveLength(0);
  expect(onRevoked).not.toHaveBeenCalled();
  expect(host.querySelector(`[data-media-post="${video1.id}"]`)).toBeTruthy();
});

test("network failure or unexpected 200 status shows safe error without removing the video", async () => {
  let attempt = 0;
  const { host, onRevoked, findButton, askToRemove } = mountSection({
    revoke: () => {
      attempt++;
      if (attempt === 1) throw new Error("sensitive upstream stack detail");
      return new Response("<html>proxy error</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
  });
  await askToRemove(0);
  for (let i = 0; i < 2; i++) {
    (await findButton("Confirm removal")).click();
    await vi.waitFor(() => {
      const alert = document.querySelector('[role="alert"]');
      expect(alert?.textContent).toBeTruthy();
      expect(alert?.textContent).not.toContain("sensitive upstream");
      // The button can be pressed again, so what it does stays said.
      expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/Harbor Signal.*undo this/s);
    });
    expect(host.querySelector(`[data-media-post="${video1.id}"]`)).toBeTruthy();
  }
  expect(onRevoked).not.toHaveBeenCalled();
});

test("sign-out discards pending confirmation and aborts an in-flight revoke", async () => {
  const ack = pendingResponse();
  const { state, onRevoked, setSession, findButton, buttons, menus, askToRemove } = mountSection({
    revoke: () => ack.promise,
  });
  await askToRemove(0);
  (await findButton("Confirm removal")).click();
  expect(state.revokes).toHaveLength(1);
  setSession(null);
  await vi.waitFor(() =>
    expect(state.revokes[0]!.init?.signal?.aborted).toBe(true),
  );
  await vi.waitFor(() => expect(buttons("Confirm removal")).toHaveLength(0));
  expect(menus()).toHaveLength(0);
  ack.resolve(new Response(null, { status: 204 }));
  await new Promise((r) => setTimeout(r, 20));
  expect(onRevoked).not.toHaveBeenCalled();
});

test("leaving the page ends its list request and what its videos were loading", async () => {
  const load = vi
    .spyOn(HTMLMediaElement.prototype, "load")
    .mockImplementation(() => {});
  try {
    const { host, state } = mountSection({ session: null });
    await vi.waitFor(() => expect(host.querySelectorAll("video")).toHaveLength(2));
    const videos = [...host.querySelectorAll("video")];
    expect(videos.map((video) => video.getAttribute("src"))).toEqual([
      video1.playbackUrl,
      video2.playbackUrl,
    ]);
    expect(state.feedSignals.at(-1)?.aborted).toBe(false);
    load.mockClear();
    dispose();
    // Without its address and a new load, a video goes on downloading.
    expect(videos.some((video) => video.hasAttribute("src"))).toBe(false);
    expect(new Set(load.mock.contexts)).toEqual(new Set(videos));
    expect(state.feedSignals.at(-1)?.aborted).toBe(true);
  } finally {
    load.mockRestore();
  }
});
