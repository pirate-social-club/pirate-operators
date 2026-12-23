// Behavioral tests for owner profile metadata editing, display, publicMedia=false
// boundaries, unknown-outcome receipt reconciliation, and session-switch isolation.
// Offline HTTP protocol simulation against real client, controller, integration,
// settings, and profile page components.
import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  OwnerProfile,
  ProfileMutation,
  ProfileMutationReceipt,
} from "../../../packages/community-profile/contracts.ts";
import { createProfileClient } from "../src/shell/profiles/client.ts";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import {
  CommunityAccountSettings,
  CommunityProfilePage,
} from "../src/shell/profiles/pages.tsx";

const communityId = "0x" + "1".repeat(64);
const authorA = "0x" + "2".repeat(64);
const authorB = "0x" + "3".repeat(64);

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

interface SimulatedServerOptions {
  initialProfile?: Partial<OwnerProfile["profile"]>;
  publicMedia?: boolean;
  failNextPutWith?: "network-after-commit" | "conflict";
}

function createSimulatedProfileServer(options: SimulatedServerOptions = {}) {
  const profiles = new Map<string, OwnerProfile["profile"]>([
    [
      authorA,
      {
        schema: "pirate.community-profile/1",
        communityId,
        authorId: authorA,
        revision: 0,
        displayName: null,
        bio: null,
        avatarRef: null,
        coverRef: null,
        ...options.initialProfile,
      },
    ],
    [
      authorB,
      {
        schema: "pirate.community-profile/1",
        communityId,
        authorId: authorB,
        revision: 0,
        displayName: "Other member",
        bio: null,
        avatarRef: null,
        coverRef: null,
      },
    ],
  ]);

  let activeAuthor = authorA;
  let activeAccount = "private-account-a";
  let failNextPutWith = options.failNextPutWith;
  const receipts = new Map<string, ProfileMutationReceipt>();
  const writes: Array<{
    body: ProfileMutation;
    csrf: string | null;
    credentials: RequestCredentials | undefined;
  }> = [];
  let receiptReads = 0;

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input), window.location.origin);
    const method = init?.method ?? "GET";

    if (url.pathname === "/api/profile/owner" && method === "GET") {
      return Response.json({
        schema: "pirate.community-profile-owner/1",
        communityId,
        accountId: activeAccount,
        profile: profiles.get(activeAuthor)!,
        capabilities: {
          metadata: true,
          publicMedia: options.publicMedia ?? false,
          handles: false,
        },
      } satisfies OwnerProfile);
    }

    if (url.pathname === "/api/profile/owner" && method === "PUT") {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as ProfileMutation;
      writes.push({
        body,
        csrf: headers.get("x-csrf-token"),
        credentials: init?.credentials,
      });

      if (failNextPutWith === "conflict") {
        failNextPutWith = undefined;
        return Response.json(
          { error: "profile_revision_conflict" },
          { status: 409 },
        );
      }

      if (!options.publicMedia && (body.avatarRef !== null || body.coverRef !== null)) {
        return Response.json(
          { error: "profile_media_unavailable" },
          { status: 409 },
        );
      }

      const current = profiles.get(activeAuthor)!;
      if (body.expectedRevision !== current.revision) {
        return Response.json(
          { error: "profile_revision_conflict" },
          { status: 409 },
        );
      }

      const next: OwnerProfile["profile"] = {
        ...current,
        revision: current.revision + 1,
        displayName: body.displayName,
        bio: body.bio,
        avatarRef: body.avatarRef,
        coverRef: body.coverRef,
      };
      profiles.set(activeAuthor, next);
      const receipt: ProfileMutationReceipt = {
        schema: "pirate.community-profile-mutation/1",
        mutationId: body.mutationId,
        profile: next,
      };
      receipts.set(body.mutationId, receipt);

      if (failNextPutWith === "network-after-commit") {
        failNextPutWith = undefined;
        throw new TypeError("simulated network drop after commit");
      }

      return Response.json(receipt);
    }

    if (url.pathname.startsWith("/api/profile/owner/mutations/") && method === "GET") {
      receiptReads++;
      const id = url.pathname.split("/").at(-1)!;
      return Response.json({
        schema: "pirate.community-profile-receipt-read/1",
        receipt: receipts.get(id) ?? null,
      });
    }

    if (url.pathname.startsWith("/api/public/authors/") && url.pathname.endsWith("/activity")) {
      const id = url.pathname.split("/")[4]!;
      return Response.json({
        schema: "pirate.community-profile-activity/1",
        communityId,
        authorId: id,
        profile: profiles.get(id)!,
        items: [],
        nextCursor: null,
        window: "current-public-catalogue",
      });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    fetcher,
    writes,
    get receiptReads() {
      return receiptReads;
    },
    switchAccount(authorId: string, accountId: string) {
      activeAuthor = authorId;
      activeAccount = accountId;
    },
    bumpRemoteRevision(displayName: string) {
      const current = profiles.get(activeAuthor)!;
      profiles.set(activeAuthor, {
        ...current,
        revision: current.revision + 1,
        displayName,
      });
    },
  };
}

function mountSettingsAndProfile(options: SimulatedServerOptions = {}) {
  const server = createSimulatedProfileServer(options);
  const host = document.createElement("div");
  document.body.append(host);
  const onProfileSaved = vi.fn();
  const [identity, setIdentity] = createSignal({
    authorId: authorA,
    csrf: "csrf-token-a",
    scopeKey: "scope-a",
  });

  disposers.push(
    render(() => {
      const integration = createCommunityProfileIntegration({
        communityId: () => communityId,
        identity,
        ready: () => true,
        client: (id) => createProfileClient(id, server.fetcher),
      });
      const shared = {
        integration,
        navigate: () => {},
        signIn: async () => {},
        logout: async () => {},
        canSignIn: true,
        canSignOut: true,
        onProfileSaved,
      };
      return (
        <div>
          <section data-test-settings>
            <CommunityAccountSettings {...shared} />
          </section>
          <section data-test-profile>
            <CommunityProfilePage
              {...shared}
              communityId={communityId}
              authorityKey={identity().scopeKey}
            />
          </section>
        </div>
      );
    }, host),
  );

  const settingsHost = () => host.querySelector<HTMLElement>("[data-test-settings]")!;
  const profileHost = () => host.querySelector<HTMLElement>("[data-test-profile]")!;

  const clickButton = async (container: HTMLElement, label: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (el) => el.textContent?.trim() === label,
    );
    expect(button, `Expected button "${label}"`).toBeDefined();
    button!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return button!;
  };

  const setInputValue = async (
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  return {
    host,
    server,
    onProfileSaved,
    settingsHost,
    profileHost,
    clickButton,
    setInputValue,
    setIdentity,
  };
}

describe("Profile metadata editing and publicMedia=false boundary", () => {
  test("edits displayName and bio via PUT /api/profile/owner, updates display, and keeps publicMedia=false unsupported", async () => {
    const f = mountSettingsAndProfile({ publicMedia: false });

    await vi.waitFor(() => {
      expect(f.settingsHost().textContent).toContain("Edit profile");
    });

    await f.clickButton(f.settingsHost(), "Edit profile");

    const editor = await vi.waitFor(() => {
      const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });

    // Public media upload is unsupported when capabilities.publicMedia is false:
    // no file inputs and no arbitrary URL text fields for avatar or cover.
    expect(editor.querySelectorAll('input[type="file"]')).toHaveLength(0);
    expect(editor.querySelector('input[name="avatarRef"]')).toBeNull();
    expect(editor.querySelector('input[name="coverRef"]')).toBeNull();
    expect(editor.textContent).toMatch(/avatar and cover\s*not available here\./i);

    const nameInput = editor.querySelector<HTMLInputElement>("#profile-display-name")!;
    const bioInput = editor.querySelector<HTMLTextAreaElement>("#profile-bio")!;
    expect(nameInput).not.toBeNull();
    expect(bioInput).not.toBeNull();

    await f.setInputValue(nameInput, "  Harbor Listener  ");
    await f.setInputValue(bioInput, "  Field recordings\nand acoustic songs.  ");
    await f.clickButton(editor, "Save profile");

    await vi.waitFor(() => {
      expect(f.server.writes).toHaveLength(1);
      expect(f.profileHost().textContent).toContain("Harbor Listener");
      expect(f.profileHost().textContent).toContain("Field recordings\nand acoustic songs.");
    });

    const write = f.server.writes[0]!;
    expect(write.csrf).toBe("csrf-token-a");
    expect(write.credentials).toBe("same-origin");
    expect(write.body.expectedRevision).toBe(0);
    expect(write.body.displayName).toBe("Harbor Listener");
    expect(write.body.bio).toBe("Field recordings\nand acoustic songs.");
    expect(write.body.avatarRef).toBeNull();
    expect(write.body.coverRef).toBeNull();
    expect(f.onProfileSaved).toHaveBeenCalledTimes(1);
  });

  test("displays existing same-origin avatar/cover and allows clearing them to null while publicMedia=false", async () => {
    const f = mountSettingsAndProfile({
      publicMedia: false,
      initialProfile: {
        revision: 2,
        displayName: "Harbor Listener",
        bio: "Initial bio",
        avatarRef: "/api/public/profile-media/avatar-1.png",
        coverRef: "/api/public/profile-media/cover-1.png",
      },
    });

    await vi.waitFor(() => {
      const imgs = [...f.profileHost().querySelectorAll("img")].map((img) => img.getAttribute("src"));
      expect(imgs).toContain(`${window.location.origin}/api/public/profile-media/avatar-1.png`);
      expect(imgs).toContain(`${window.location.origin}/api/public/profile-media/cover-1.png`);
    });

    await f.clickButton(f.settingsHost(), "Edit profile");
    const editor = await vi.waitFor(() => {
      const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });

    expect(editor.querySelectorAll('input[type="file"]')).toHaveLength(0);
    await f.clickButton(editor, "Remove avatar");
    await f.clickButton(editor, "Remove cover");
    await f.clickButton(editor, "Save profile");

    await vi.waitFor(() => {
      expect(f.server.writes).toHaveLength(1);
      expect(f.profileHost().querySelectorAll("img")).toHaveLength(0);
    });

    const write = f.server.writes[0]!;
    expect(write.body.expectedRevision).toBe(2);
    expect(write.body.avatarRef).toBeNull();
    expect(write.body.coverRef).toBeNull();
    expect(write.body.displayName).toBe("Harbor Listener");
    expect(write.body.bio).toBe("Initial bio");
  });

  test("rejects overlong or control-character metadata before issuing PUT", async () => {
    const f = mountSettingsAndProfile({ publicMedia: false });
    await vi.waitFor(() => {
      expect(f.settingsHost().textContent).toContain("Edit profile");
    });
    await f.clickButton(f.settingsHost(), "Edit profile");

    const editor = await vi.waitFor(() => {
      const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });

    const nameInput = editor.querySelector<HTMLInputElement>("#profile-display-name")!;
    await f.setInputValue(nameInput, "a".repeat(81));
    await f.clickButton(editor, "Save profile");

    await vi.waitFor(() => {
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("80");
    });
    expect(f.server.writes).toHaveLength(0);

    await f.setInputValue(nameInput, "Bad\u0007Name");
    await f.clickButton(editor, "Save profile");
    await vi.waitFor(() => {
      expect(editor.querySelector('[role="alert"]')?.textContent).toMatch(/unsupported characters/i);
    });
    expect(f.server.writes).toHaveLength(0);
  });

  test("reconciles unknown save outcome via receipt lookup without issuing a second PUT", async () => {
    const f = mountSettingsAndProfile({
      publicMedia: false,
      failNextPutWith: "network-after-commit",
    });

    await vi.waitFor(() => {
      expect(f.settingsHost().textContent).toContain("Edit profile");
    });
    await f.clickButton(f.settingsHost(), "Edit profile");

    const editor = await vi.waitFor(() => {
      const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });

    const nameInput = editor.querySelector<HTMLInputElement>("#profile-display-name")!;
    await f.setInputValue(nameInput, "Recovered Name");
    await f.clickButton(editor, "Save profile");

    await vi.waitFor(() => {
      expect(editor.textContent).toContain("Check save status");
    });
    expect(f.server.writes).toHaveLength(1);

    await f.clickButton(editor, "Check save status");

    await vi.waitFor(() => {
      expect(f.profileHost().textContent).toContain("Recovered Name");
    });
    expect(f.server.writes).toHaveLength(1);
    expect(f.server.receiptReads).toBeGreaterThanOrEqual(2);
    expect(f.onProfileSaved).toHaveBeenCalledTimes(1);
  });

  test("offers Reload profile on 409 revision conflict and clears draft on session switch", async () => {
    const f = mountSettingsAndProfile({
      publicMedia: false,
      failNextPutWith: "conflict",
    });

    await vi.waitFor(() => {
      expect(f.settingsHost().textContent).toContain("Edit profile");
    });
    await f.clickButton(f.settingsHost(), "Edit profile");

    const editor = await vi.waitFor(() => {
      const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });

    const nameInput = editor.querySelector<HTMLInputElement>("#profile-display-name")!;
    await f.setInputValue(nameInput, "Stale Draft");
    await f.clickButton(editor, "Save profile");

    await vi.waitFor(() => {
      expect(editor.textContent).toContain("Reload profile");
    });

    f.server.bumpRemoteRevision("Server Name");
    await f.clickButton(editor, "Reload profile");
    await vi.waitFor(() => {
      expect(f.profileHost().textContent).toContain("Server Name");
    });

    // Switch authenticated session while draft is open: editor closes and discards draft.
    await f.setInputValue(nameInput, "Private Unsaved Draft");
    f.server.switchAccount(authorB, "private-account-b");
    f.setIdentity({
      authorId: authorB,
      csrf: "csrf-token-b",
      scopeKey: "scope-b",
    });

    await vi.waitFor(() => {
      expect(f.settingsHost().querySelector("[data-profile-editor]")).toBeNull();
      expect(f.settingsHost().textContent).toContain("Other member");
      expect(f.settingsHost().textContent).not.toContain("Private Unsaved Draft");
    });
  });
});
