// Mounted public route, real profile client and offline HTTP responses.
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import { MountedCommunityProfiles } from "../src/shell/profiles/mounted-routes.tsx";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "2".repeat(64);
const viewer = {
  authenticated: true as const,
  authorId: "0x" + "3".repeat(64),
  mossAddress: "0x" + "A".repeat(40),
  csrf: "fixture-session",
  publisher: true,
  liveHost: true,
};
const config = {
  schema: "pirate.community-config/4",
  communityId,
  app: { origin: location.origin },
  controller: viewer.mossAddress.toLowerCase(),
};
const path = "/api/public/authors/" + authorId;
const avatar = path + "/media/avatar/" + "a".repeat(64) + ".png";
const cover = path + "/media/cover/" + "b".repeat(64) + ".png";
const replacement = path + "/media/avatar/" + "c".repeat(64) + ".png";
const member = {
  schema: "pirate.community-profile/1",
  communityId,
  authorId,
  revision: 7,
  displayName: "Member" as string | null,
  bio: null,
  avatarRef: avatar as string | null,
  coverRef: cover as string | null,
};

let dispose: () => void;
afterEach(() => {
  dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(
  options: {
    config?: typeof config;
    profile?: typeof member;
    anonymous?: boolean;
    ownerId?: string;
    write?: (url: string, body: unknown) => Response | Promise<Response>;
    blocked?: boolean;
    blockRead?: () => Response | Promise<Response>;
  } = {},
) {
  const [session, setSession] = createSignal(options.anonymous ? null : viewer);
  const [refresh, setRefresh] = createSignal(0);
  const writes: (RequestInit & { url: string })[] = [];
  const state = {
    profile: options.profile ?? member,
    blocked: options.blocked,
    lists: 0,
    reads: 0,
  };
  const fetcher: typeof fetch = async (input, init) => {
    if (init?.method === "POST") {
      writes.push({ ...init, url: String(input) });
      return options.write?.(String(input), init.body ? JSON.parse(String(init.body)) : undefined) ?? Response.json({ revision: 8 });
    }
    switch (String(input)) {
      case "/api/profile/owner":
        return Response.json({
          schema: "pirate.community-profile-owner/1",
          communityId,
          accountId: "operator",
          profile: { ...member, authorId: options.ownerId ?? viewer.authorId },
          capabilities: { metadata: true, publicMedia: true, handles: false },
        });
      case "/.well-known/pirate-community.json":
        return Response.json(options.config ?? config);
      case "/api/profile/operator/block/" + authorId:
        return options.blockRead
          ? options.blockRead()
          : state.blocked === undefined
            ? Response.json({ error: "account_not_blockable" }, { status: 409 })
            : Response.json({ blocked: state.blocked });
      case path:
        state.reads++;
        return Response.json(state.profile);
      case "/api/public/authors?ids=" + authorId:
        state.lists++;
        return Response.json({
          schema: "pirate.community-profile-list/1",
          communityId,
          profiles: [state.profile],
        });
      case path + "/activity":
      case path + "/activity?limit=20":
        return Response.json({
          schema: "pirate.community-profile-activity/1",
          communityId,
          authorId,
          profile: state.profile,
          window: "current-public-catalogue",
          items: [],
          nextCursor: null,
        });
      default:
        throw Error("Unexpected request");
    }
  };
  vi.stubGlobal("fetch", fetcher);
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => {
    const integration = createCommunityProfileIntegration({
      communityId: () => communityId,
      identity: () => session() && { ...session()!, scopeKey: session()!.csrf },
      ready: () => true,
      skipAnonymousOwnerRead: true,
    });
    return (
      <MountedCommunityProfiles
        integration={integration}
        communityId={communityId}
        view="profile"
        hash={"#profile-" + authorId}
        authorIds={[authorId]}
        session={session()}
        authorityKey={session()?.csrf + "/" + refresh()}
        onProfileSaved={() => setRefresh((v) => v + 1)}
        canSignIn
        navigate={() => {}}
        signIn={async () => {}}
        logout={async () => {}}
      >
        {() => null}
      </MountedCommunityProfiles>
    );
  }, host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label,
    );
  const find = async (label: string) => {
    await vi.waitFor(() => expect(button(label), label).toBeDefined());
    return button(label)!;
  };
  return { host, writes, button, find, state, setSession };
}

test.each([
  { anonymous: true },
  { config: { ...config, controller: "0x" + "b".repeat(40) } },
  { config: { ...config, communityId: viewer.authorId } },
  { config: { ...config, app: { origin: "https://other.invalid" } } },
  { ownerId: authorId },
  { profile: { ...member, revision: 0 } },
  {
    profile: {
      ...member,
      avatarRef: cover,
      coverRef: cover.replace(authorId, viewer.authorId),
    },
  },
  { profile: { ...member, avatarRef: null, coverRef: "/api/public/other" } },
])(
  "no moderation controls outside the current controller and exact member media (%#)",
  async (options) => {
    const { host, writes } = mount(options);
    await vi.waitFor(() =>
      expect(host.querySelector("h1")?.textContent).toBe("Member"),
    );
    expect(host.textContent).not.toMatch(
      /Remove avatar|Remove cover|Moderation/i,
    );
    expect(writes).toHaveLength(0);
  },
);

test("cancel preserves both images, confirmation posts only the selected version once and refreshes authors", async () => {
  const { find, writes, state, host } = mount();
  (await find("Remove avatar")).click();
  (await find("Cancel")).click();
  expect(writes).toHaveLength(0);
  (await find("Remove cover")).click();
  const confirm = await find("Confirm removal");
  expect(state.reads).toBeGreaterThan(1);
  expect(writes).toHaveLength(0);
  state.profile = { ...member, coverRef: null, revision: 8 };
  confirm.click();
  confirm.click();
  await vi.waitFor(() => expect(state.lists).toBe(2));
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    url: "/api/profile/operator/remove-media",
    credentials: "same-origin",
  });
  const headers = new Headers(writes[0].headers);
  expect(headers.get("x-csrf-token")).toBe(viewer.csrf);
  expect(headers.get("content-type")).toBe("application/json");
  expect(JSON.parse(String(writes[0].body))).toEqual({
    mediaRef: cover,
    expectedRevision: 7,
  });
  await find("Remove avatar");
  expect(host.textContent).not.toContain("Remove cover");
  expect(host.querySelector("img")?.getAttribute("src")).toContain(avatar);
});

test("a replacement before review or a 409 after review refreshes without replaying consent", async () => {
  const { find, button, writes, state, host } = mount({
    write: () => new Response(null, { status: 409 }),
  });
  await find("Remove avatar");
  state.profile = { ...member, avatarRef: replacement, revision: 8 };
  button("Remove avatar")!.click();
  await vi.waitFor(() =>
    expect(host.querySelector('img[src$="' + replacement + '"]')).toBeTruthy(),
  );
  expect(button("Confirm removal")).toBeUndefined();
  expect(writes).toHaveLength(0);
  (await find("Remove avatar")).click();
  const confirm = await find("Confirm removal");
  state.profile = { ...member, avatarRef: null, revision: 9 };
  confirm.click();
  await vi.waitFor(() => expect(state.lists).toBe(3));
  await find("Remove cover");
  expect(writes).toHaveLength(1);
  expect(JSON.parse(String(writes[0].body))).toEqual({
    mediaRef: replacement,
    expectedRevision: 8,
  });
  expect(button("Confirm removal")).toBeUndefined();
  expect(button("Remove avatar")).toBeUndefined();
});

test("sign-out discards a pending confirmation", async () => {
  const { find, setSession, button, writes } = mount();
  (await find("Remove avatar")).click();
  const confirm = await find("Confirm removal");
  setSession(null);
  await vi.waitFor(() => expect(button("Confirm removal")).toBeUndefined());
  confirm.click();
  expect(writes).toHaveLength(0);
});

test.each([401, 403])(
  "authority refusal %i hides both actions",
  async (status) => {
    const { find, button, writes } = mount({
      write: () => new Response(null, { status }),
    });
    (await find("Remove avatar")).click();
    (await find("Confirm removal")).click();
    await vi.waitFor(() => expect(button("Confirm removal")).toBeUndefined());
    expect(button("Remove avatar")).toBeUndefined();
    expect(button("Remove cover")).toBeUndefined();
    expect(writes).toHaveLength(1);
  },
);

test("an uncertain outcome reloads the member without repeating the write", async () => {
  const { find, writes, state, button } = mount({
    write: () => {
      throw Error("offline");
    },
  });
  (await find("Remove cover")).click();
  (await find("Confirm removal")).click();
  await vi.waitFor(() => expect(state.lists).toBe(2));
  await find("Remove cover");
  expect(button("Confirm removal")).toBeUndefined();
  expect(writes).toHaveLength(1);
});

test("Block and Unblock each send one command and show the state after it", async () => {
  const bare = { ...member, revision: 0, avatarRef: null, coverRef: null };
  const { find, button, writes, state } = mount({
    profile: bare,
    blocked: false,
    write: () => Response.json({ blocked: (state.blocked = !state.blocked) }),
  });
  const block = await find("Block");
  expect(button("Unblock")).toBeUndefined();
  block.click();
  block.click();
  const unblock = await find("Unblock");
  expect(button("Block")).toBeUndefined();
  unblock.click();
  await find("Block");
  expect(writes.map(({ url, body }) => [url, body])).toEqual([
    ["/api/profile/operator/block/" + authorId, '{"blocked":true}'],
    ["/api/profile/operator/block/" + authorId, '{"blocked":false}'],
  ]);
  for (const write of writes)
    expect(new Headers(write.headers).get("x-csrf-token")).toBe(viewer.csrf);
});

test("only the controller sees Block, and only for an account that can be blocked", async () => {
  const first = mount({
    config: { ...config, controller: "0x" + "b".repeat(40) },
    blocked: false,
  });
  await vi.waitFor(() =>
    expect(first.host.querySelector("h1")?.textContent).toBe("Member"),
  );
  expect(first.button("Block")).toBeUndefined();
  dispose();
  document.body.replaceChildren();
  const second = mount();
  await second.find("Remove avatar");
  expect(second.button("Block")).toBeUndefined();
});

test("a blocked member's avatar and cover can be removed while blocked, without showing the pictures", async () => {
  const empty = { ...member, revision: 0, displayName: null, bio: null, avatarRef: null, coverRef: null };
  const hidden = {
    blocked: true,
    revision: 7,
    avatarRef: avatar as string | null,
    coverRef: cover as string | null,
  };
  const { find, button, writes, state, host } = mount({
    profile: empty,
    blockRead: () => Response.json(hidden),
    write: (_url, body) => {
      const { mediaRef, expectedRevision } = body as { mediaRef: string; expectedRevision: number };
      if (mediaRef === hidden.avatarRef) hidden.avatarRef = null;
      if (mediaRef === hidden.coverRef) hidden.coverRef = null;
      hidden.revision = expectedRevision + 1;
      return Response.json({ revision: hidden.revision });
    },
  });
  await find("Unblock");
  await find("Remove avatar");
  await find("Remove cover");
  expect([...host.querySelectorAll("img")].map((img) => img.getAttribute("src"))).not.toContain(avatar);
  expect([...host.querySelectorAll("img")].map((img) => img.getAttribute("src"))).not.toContain(cover);

  button("Remove avatar")!.click();
  (await find("Confirm removal")).click();
  await vi.waitFor(() => expect(state.lists).toBe(2));
  expect(writes).toHaveLength(1);
  expect(JSON.parse(String(writes[0].body))).toEqual({ mediaRef: avatar, expectedRevision: 7 });
  await find("Remove cover");
  expect(button("Remove avatar")).toBeUndefined();
  await find("Unblock");

  // A revision change between mount and review reloads without opening confirmation.
  hidden.revision = 9;
  button("Remove cover")!.click();
  await vi.waitFor(() => expect(state.lists).toBe(3));
  expect(button("Confirm removal")).toBeUndefined();
  expect(writes).toHaveLength(1);

  (await find("Remove cover")).click();
  (await find("Confirm removal")).click();
  await vi.waitFor(() => expect(state.lists).toBe(4));
  expect(writes).toHaveLength(2);
  expect(JSON.parse(String(writes[1].body))).toEqual({ mediaRef: cover, expectedRevision: 9 });
  await find("Unblock");
  expect(button("Remove cover")).toBeUndefined();
  expect(button("Remove avatar")).toBeUndefined();
});

test("confirming after a late block lookup sends the reviewed pair, which the server refuses", async () => {
  let resolveBlock!: (response: Response) => void;
  let blockCalls = 0;
  let lateRead = false;
  const { find, button, writes, state } = mount({
    blockRead: () =>
      blockCalls++ === 0
        ? new Promise<Response>((resolve) => {
            resolveBlock = resolve;
          })
        : Response.json({ blocked: true, revision: 8, avatarRef: replacement, coverRef: cover }),
    write: (_url, body) => {
      const { mediaRef, expectedRevision } = body as { mediaRef: string; expectedRevision: number };
      return mediaRef === replacement && expectedRevision === 8
        ? Response.json({ revision: 9 })
        : new Response(null, { status: 409 });
    },
  });
  (await find("Remove avatar")).click();
  const confirm = await find("Confirm removal");
  await vi.waitFor(() => expect(blockCalls).toBe(1));

  // While confirmation is open, the member replaced the avatar and was blocked,
  // and the mount's block read resolves with the replacement reference.
  state.profile = { ...member, revision: 0, displayName: null, bio: null, avatarRef: null, coverRef: null };
  const late = Response.json({ blocked: true, revision: 8, avatarRef: replacement, coverRef: cover });
  const parse = late.json.bind(late);
  late.json = async () => {
    const value = await parse();
    lateRead = true;
    return value;
  };
  resolveBlock(late);
  await vi.waitFor(() => expect(lateRead).toBe(true));
  await new Promise((done) => setTimeout(done, 0));

  confirm.click();
  await vi.waitFor(() => expect(state.lists).toBe(2));
  expect(writes).toHaveLength(1);
  expect(JSON.parse(String(writes[0].body))).toEqual({ mediaRef: avatar, expectedRevision: 7 });
  expect(button("Confirm removal")).toBeUndefined();
  await find("Unblock");
});
