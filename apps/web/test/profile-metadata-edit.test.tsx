// Behavioral tests for owner profile metadata editing, display, publicMedia=false
// boundaries, unknown-outcome receipt reconciliation, and session-switch isolation.
// Offline HTTP protocol simulation against real client, controller, integration,
// settings, and profile page components.
import { askBeforeLeaving } from "../src/live/live-hold.ts";
import { createSignal, Show } from "solid-js";
import { render } from "@solidjs/web";
import { within } from "storybook/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  OwnerProfile,
  ProfileMutation,
  ProfileMutationReceipt,
} from "../../../packages/community-profile/contracts.ts";
import * as pictures from "../src/live/member-picture.ts";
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
  failNextPutWith?: "network-after-commit" | "conflict" | "unconfirmed-media";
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
  const receiptIds: string[] = [];
  let failReceipt = false;

  // Deliver headers immediately and let the test finish the JSON read even after abort.
  type Reply = "receipt" | "put" | "owner";
  let hold: { kind: Reply; wait: () => Promise<void> } | undefined;
  function json(kind: Reply, value: unknown, init?: ResponseInit) {
    const response = Response.json(value, init);
    if (hold?.kind === kind) {
      const { wait } = hold;
      hold = undefined;
      const decode = response.json.bind(response);
      response.json = async () => {
        const body = await decode();
        await wait();
        return body;
      };
    }
    return response;
  }

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input), window.location.origin);
    const method = init?.method ?? "GET";

    if (url.pathname === "/api/profile/owner" && method === "GET") {
      return json("owner", {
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
        return json(
          "put",
          { error: "profile_revision_conflict" },
          { status: 409 },
        );
      }

      if (failNextPutWith === "unconfirmed-media") {
        failNextPutWith = undefined;
        failReceipt = true;
        return json("put", { error: "profile_media_unavailable" }, { status: 503 });
      }

      const current = profiles.get(activeAuthor)!;
      if (body.expectedRevision !== current.revision) {
        return json(
          "put",
          { error: "profile_revision_conflict" },
          { status: 409 },
        );
      }

      if (!options.publicMedia && (body.avatarRef !== null || body.coverRef !== null)) {
        return json("put", { error: "profile_media_unavailable" }, { status: 409 });
      }

      const { returnHeld: _clearedReturnHeld, ...base } = current;
      const next: OwnerProfile["profile"] = {
        ...base,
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

      return json("put", receipt);
    }

    if (url.pathname.startsWith("/api/profile/owner/mutations/") && method === "GET") {
      const id = url.pathname.split("/").at(-1)!;
      receiptIds.push(id);
      if (failReceipt) {
        failReceipt = false;
        return json("receipt", { error: "profile_media_unavailable" }, { status: 409 });
      }
      return json("receipt", {
        schema: "pirate.community-profile-receipt-read/1",
        receipt: receipts.get(id) ?? null,
      });
    }

    if (url.pathname.startsWith("/api/public/authors/") && url.pathname.endsWith("/activity")) {
      const id = url.pathname.split("/")[4]!;
      const { returnHeld: _omitted, ...publicProfile } = profiles.get(id)!;
      return Response.json({
        schema: "pirate.community-profile-activity/1",
        communityId,
        authorId: id,
        profile: publicProfile,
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
    holdNextBody(kind: Reply) {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const reading = new Promise<void>((resolve) => {
        hold = {
          kind,
          wait() {
            resolve();
            return pending;
          },
        };
      });
      return {
        reading,
        async finish() {
          release();
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
      };
    },
    receiptIds,
    get receiptReads() {
      return receiptIds.length;
    },
    switchAccount(authorId: string, accountId: string) {
      activeAuthor = authorId;
      activeAccount = accountId;
    },
    bumpRemoteRevision(
      displayName: string | null,
      patch?: Partial<OwnerProfile["profile"]>,
    ) {
      const current = profiles.get(activeAuthor)!;
      const next: OwnerProfile["profile"] = {
        ...current,
        revision: current.revision + 1,
        displayName,
        ...patch,
      };
      if (patch && "returnHeld" in patch && patch.returnHeld === undefined) {
        delete next.returnHeld;
      }
      profiles.set(activeAuthor, next);
    },
  };
}

const pressKey = (target: Element, name: string) => {
  for (const type of ["keydown", "keyup"])
    target.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true }));
};
const pictureActions = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
/** Opens the menu of a picture and gives the words it offers. */
async function openPictureMenu(editor: HTMLElement, label: string) {
  await vi.waitFor(() => expect(pictureActions()).toHaveLength(0));
  // The page takes the focus to its heading when it opens, which closes a menu.
  await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body));
  const button = await within(editor).findByRole("button", { name: label });
  button.focus();
  pressKey(button, "ArrowDown");
  await vi.waitFor(() => expect(pictureActions().length, `menu of "${label}"`).toBeGreaterThan(0));
  // The menu takes the focus after its next paint.
  await new Promise((settled) => setTimeout(settled, 100));
  return pictureActions().map((item) => item.textContent?.trim());
}
async function choosePictureAction(label: string) {
  for (let step = 0; document.activeElement?.textContent?.trim() !== label; step++) {
    expect(step, `Expected "${label}" in the menu`).toBeLessThan(3);
    pressKey(document.activeElement!, "ArrowDown");
    await new Promise((settled) => setTimeout(settled, 0));
  }
  pressKey(document.activeElement!, "Enter");
  await new Promise((settled) => setTimeout(settled, 0));
}

function mountSettingsAndProfile(options: SimulatedServerOptions = {}) {
  const server = createSimulatedProfileServer(options);
  const host = document.createElement("div");
  document.body.append(host);
  const onProfileSaved = vi.fn();
  const [showSettings, setShowSettings] = createSignal(true);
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
            <Show when={showSettings()}>
              <CommunityAccountSettings {...shared} />
            </Show>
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
    setShowSettings,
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
    await f.clickButton(editor, "Save");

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
    // The page itself has no Remove. Pressing a picture offers it, and nothing
    // else where the community takes no new ones.
    expect(within(editor).queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(await openPictureMenu(editor, "Change avatar")).toEqual(["Remove"]);
    await choosePictureAction("Remove");
    await within(editor).findByRole("button", { name: "Keep avatar" });
    expect(await openPictureMenu(editor, "Cover")).toEqual(["Remove"]);
    await choosePictureAction("Remove");
    await within(editor).findByRole("button", { name: "Keep cover" });
    await f.clickButton(editor, "Save");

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

  test.each([
    { lang: "en", edit: "Edit profile", avatar: "Change avatar", cover: "Cover", choices: ["New picture", "Remove"], keep: "Keep avatar" },
    { lang: "ar", edit: "Edit profile", avatar: "تغيير الصورة الشخصية", cover: "الغلاف", choices: ["صورة جديدة", "إزالة"], keep: "إبقاء الصورة الشخصية" },
  ])("pressing a picture offers a new one or none ($lang)", async ({ lang, edit, avatar, cover, choices, keep }) => {
    const address = location.href;
    history.replaceState(null, "", "?lang=" + lang);
    try {
      const f = mountSettingsAndProfile({
        publicMedia: true,
        initialProfile: {
          revision: 2,
          avatarRef: "/api/public/profile-media/avatar-1.png",
          coverRef: "/api/public/profile-media/cover-1.png",
        },
      });
      (await within(f.settingsHost()).findByRole("button", { name: edit })).click();
      const editor = await vi.waitFor(() => {
        const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
        expect(node).not.toBeNull();
        return node!;
      });
      const [avatarInput, coverInput] = [...editor.querySelectorAll<HTMLInputElement>('input[type="file"]')];
      for (const [label, input] of [[avatar, avatarInput!], [cover, coverInput!]] as const) {
        const choose = vi.spyOn(input, "click").mockImplementation(() => {});
        expect(await openPictureMenu(editor, label)).toEqual(choices);
        expect(choose).not.toHaveBeenCalled();
        await choosePictureAction(choices[0]!);
        await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
      }
      await openPictureMenu(editor, avatar);
      await choosePictureAction(choices[1]!);
      await within(editor).findByRole("button", { name: keep });
      expect(f.server.writes).toHaveLength(0);
    } finally {
      history.replaceState(null, "", address);
    }
  });

  test("without a picture, pressing opens the file choice at once", async () => {
    const f = mountSettingsAndProfile({ publicMedia: true });
    (await within(f.settingsHost()).findByRole("button", { name: "Edit profile" })).click();
    const editor = await vi.waitFor(() => {
      const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });
    const inputs = [...editor.querySelectorAll<HTMLInputElement>('input[type="file"]')];
    for (const [index, label] of ["Add avatar", "Add cover"].entries()) {
      const choose = vi.spyOn(inputs[index]!, "click").mockImplementation(() => {});
      within(editor).getByRole("button", { name: label }).click();
      expect(choose).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[role="menu"]')).toBeNull();
    }
    expect(within(editor).queryByRole("button", { name: "Cover" })).toBeNull();
  });

  test("Profile Edit opens once, ordinary Settings starts closed", async () => {
    const f = mountSettingsAndProfile();
    const settings = within(f.settingsHost());
    const edit = await within(f.profileHost()).findByRole("link", { name: "Edit" });
    const leaveSettings = async () => {
      f.setShowSettings(false);
      await vi.waitFor(() => expect(f.settingsHost().childElementCount).toBe(0));
    };
    await leaveSettings();
    edit.addEventListener("click", (event) => event.preventDefault(), { once: true });
    edit.click();
    f.setShowSettings(true);
    await settings.findByRole("button", { name: "Save" });
    expect(settings.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(settings.queryByRole("button", { name: "View profile" })).toBeNull();
    await leaveSettings();
    f.setShowSettings(true);
    await settings.findByRole("button", { name: "Edit profile" });
    expect(settings.queryByRole("textbox", { name: /^Name/ })).toBeNull();
  });

  for (const replayed of [false, true]) {
    test.each(["avatar", "cover"] as const)(
      `a missing %s can be removed without a preview or uploads (replayed ${replayed})`,
      async (slot) => {
        // A guarded image read failed. The client still has the saved reference.
        const preview = vi.spyOn(pictures, "createMemberPicture").mockReturnValue(() => undefined);
        disposers.push(() => preview.mockRestore());
        const ref = `/api/public/authors/${authorA}/media/${slot}/missing.png`;
        const key = slot === "avatar" ? "avatarRef" : "coverRef";
        const f = mountSettingsAndProfile({
          initialProfile: { revision: 4, [key]: ref },
          publicMedia: false,
          // Exercise both direct refusal and replay after an inconclusive write and lookup.
          failNextPutWith: replayed ? "unconfirmed-media" : undefined,
        });
        const ui = within(f.settingsHost());
        (await ui.findByRole("button", { name: "Edit profile" })).click();
        const name = await ui.findByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
        const bio = ui.getByRole("textbox", { name: /Bio/ }) as HTMLTextAreaElement;
        const save = () => ui.getByRole("button", { name: "Save" }) as HTMLButtonElement;
        const remove = { name: `Remove ${slot}` };
        expect(name.form!.querySelector('input[type="file"], img')).toBeNull();
        await f.setInputValue(name, "Updated profile");
        await f.setInputValue(bio, "Keep this draft");
        save().click();
        if (replayed) {
          const check = { name: "Check save status" };
          const retry = await ui.findByRole("button", check);
          expect(ui.queryByRole("button", remove)).toBeNull();
          const failure = f.server.holdNextBody("receipt");
          retry.click();
          await failure.reading;
          await failure.finish();
          const again = await ui.findByRole("button", check);
          expect(save().disabled).toBe(true);
          expect(f.server.writes).toHaveLength(1);
          again.click();
        }

        await ui.findByText(/Remove the unavailable picture/);
        expect(ui.queryByRole("button", { name: "Reload profile" })).toBeNull();
        expect(ui.queryByRole("button", { name: "Check save status" })).toBeNull();
        expect(ui.queryByText("Profile saved.")).toBeNull();
        expect(f.onProfileSaved).not.toHaveBeenCalled();
        expect(name.isConnected && bio.isConnected).toBe(true);
        expect(name.disabled || bio.disabled || save().disabled).toBe(false);
        expect(name.value).toBe("Updated profile");
        expect(bio.value).toBe("Keep this draft");
        const first = f.server.writes[0]!.body;
        expect(first).toMatchObject({
          expectedRevision: 4, displayName: "Updated profile", bio: "Keep this draft", [key]: ref,
        });
        expect(f.server.receiptIds).toEqual(Array(replayed ? 3 : 1).fill(first.mutationId));
        expect(f.server.writes.map((write) => write.body)).toEqual(replayed ? [first, first] : [first]);

        ui.getByRole("button", remove).click();
        const keep = await ui.findByRole("button", { name: `Keep ${slot}` });
        expect(ui.queryByRole("button", remove)).toBeNull();
        keep.click();
        (await ui.findByRole("button", remove)).click();
        await ui.findByRole("button", { name: `Keep ${slot}` });
        save().click();
        await vi.waitFor(() => expect(f.onProfileSaved).toHaveBeenCalledTimes(1));
        expect(f.server.writes).toHaveLength(replayed ? 3 : 2);
        const saved = f.server.writes.at(-1)!.body;
        expect(saved.mutationId).not.toBe(first.mutationId);
        expect(f.server.receiptIds.at(-1)).toBe(saved.mutationId);
        expect(saved).toMatchObject({
          expectedRevision: 4, displayName: "Updated profile", bio: "Keep this draft",
          avatarRef: null, coverRef: null,
        });
        expect(f.profileHost().textContent).toContain("Keep this draft");
        expect(ui.queryByText(/Remove the unavailable picture/)).toBeNull();
        expect(ui.queryByRole("button", remove)).toBeNull();
      },
    );
  }

  test("Close and reopen during a delayed PUT keep a single save and deliver its result", async () => {
    const f = mountSettingsAndProfile();
    const ui = within(f.settingsHost());
    const edit = await ui.findByRole("button", { name: "Edit profile" });
    edit.click();
    const input = await ui.findByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await f.setInputValue(input, "Delayed update");
    const held = f.server.holdNextBody("put");
    ui.getByRole("button", { name: "Save" }).click();
    await held.reading;
    ui.getByRole("button", { name: "Close" }).click();
    await vi.waitFor(() => expect(document.activeElement).toBe(edit));
    edit.click();
    const saving = await ui.findByRole("button", { name: "Saving…" }) as HTMLButtonElement;
    expect(saving.disabled).toBe(true);
    expect(input.disabled).toBe(true);
    saving.click();
    input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(f.onProfileSaved).not.toHaveBeenCalled();
    await held.finish();
    await ui.findByText("Profile saved.");
    expect(f.profileHost().textContent).toContain("Delayed update");
    expect(f.server.receiptIds).toEqual([f.server.writes[0]!.body.mutationId]);
    expect(f.server.writes).toHaveLength(1);
    expect(f.onProfileSaved).toHaveBeenCalledTimes(1);
  });

  test("the editor page asks before a draft is lost and keeps it through a lost reply, with one Save", async () => {
    const f = mountSettingsAndProfile({ failNextPutWith: "network-after-commit" });
    const page = within(f.settingsHost());
    const edit = await page.findByRole("button", { name: "Edit profile" });
    edit.click();
    const heading = await page.findByRole("heading", { name: "Edit profile", level: 1 });
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    expect(page.queryByRole("button", { name: "View profile" })).toBeNull();
    expect(page.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(page.queryByText("Everyone can see your name, bio and pictures.")).toBeNull();
    expect(page.queryByText(/\/80|\/2000/)).toBeNull();
    const input = () => page.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await f.setInputValue(input(), "Draft member");
    page.getByRole("button", { name: "Close" }).click();
    const question = () => within(document.body).findByRole("dialog", { name: "Discard your changes?" });
    within(await question()).getByRole("button", { name: "Keep" }).click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(input().value).toBe("Draft member");
    expect(askBeforeLeaving()).toBe(true);
    within(await question()).getByRole("button", { name: "Discard" }).click();
    await vi.waitFor(() => expect(document.activeElement).toBe(edit));
    expect(page.getByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(page.queryByRole("button", { name: "Save" })).toBeNull();
    expect(f.server.writes).toHaveLength(0);

    edit.click();
    const save = await page.findByRole("button", { name: "Save" });
    expect(input().value).toBe("");
    expect(askBeforeLeaving()).toBe(false);
    await f.setInputValue(input(), "Draft member");
    const lookup = f.server.holdNextBody("receipt");
    save.click();
    await lookup.reading;
    page.getByRole("button", { name: "Close" }).click();
    await vi.waitFor(() => expect(document.activeElement).toBe(edit));
    expect(page.queryByRole("textbox", { name: /^Name/ })).toBeNull();
    edit.click();
    const saving = await page.findByRole("button", { name: "Saving…" }) as HTMLButtonElement;
    expect(saving.disabled).toBe(true);
    expect(input().value).toBe("Draft member");
    expect(input().disabled).toBe(true);
    saving.click();
    input().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(f.server.receiptReads).toBe(1);
    expect(f.server.writes).toHaveLength(0);
    await lookup.finish();

    await page.findByRole("button", { name: "Check save status" });
    page.getByRole("button", { name: "Close" }).click();
    await vi.waitFor(() => expect(document.activeElement).toBe(edit));
    edit.click();
    const check = await page.findByRole("button", { name: "Check save status" });
    expect((page.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(input().disabled).toBe(true);
    expect(input().value).toBe("Draft member");
    check.click();
    await page.findByText("Profile saved.");
    expect(f.server.receiptReads).toBe(2);
    expect(f.server.writes).toHaveLength(1);
    expect(f.server.writes[0]!.body.displayName).toBe("Draft member");
    expect(f.profileHost().textContent).toContain("Draft member");
    expect(f.onProfileSaved).toHaveBeenCalledTimes(1);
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
    await f.clickButton(editor, "Save");

    await vi.waitFor(() => {
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("80");
    });
    expect(f.server.writes).toHaveLength(0);

    await f.setInputValue(nameInput, "Bad\u0007Name");
    await f.clickButton(editor, "Save");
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
    await f.clickButton(editor, "Save");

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

  for (const renew of [false, true]) {
    test.each(["receipt", "put", "media", "conflict", "reload"] as const)(
      `a late %s cannot affect the ${renew ? "renewed session" : "other account"}`,
      async (phase) => {
        const f = mountSettingsAndProfile({
          initialProfile: phase === "media" ? { coverRef: "/api/public/profile-media/missing.png" } : {},
        });
        const page = within(f.settingsHost());
        const open = async () => {
          (await page.findByRole("button", { name: "Edit profile" })).click();
          return await page.findByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
        };
        await f.setInputValue(await open(), "First draft");
        if (phase === "conflict" || phase === "reload") f.server.bumpRemoteRevision("Remote edit");
        if (phase === "reload") {
          page.getByRole("button", { name: "Save" }).click();
          await page.findByRole("button", { name: "Reload profile" });
        }
        const held = f.server.holdNextBody(
          phase === "reload" ? "owner" : phase === "receipt" ? "receipt" : "put",
        );
        page.getByRole("button", { name: phase === "reload" ? "Reload profile" : "Save" }).click();
        await held.reading;
        if (phase !== "reload") {
          page.getByRole("button", { name: "Close" }).click();
          await page.findByRole("button", { name: "Edit profile" });
        }
        if (!renew) f.server.switchAccount(authorB, "private-account-b");
        // A higher revision alone must never count as success for the old save.
        f.server.bumpRemoteRevision("Other member");
        f.setIdentity({ authorId: renew ? authorA : authorB, csrf: "csrf-token-b", scopeKey: "scope-b" });
        await page.findByText("Other member");
        expect(f.settingsHost().querySelector("[data-profile-editor]")).toBeNull();
        const current = await open();
        expect(current.value).toBe("Other member");
        await f.setInputValue(current, "Second draft");
        // A stale reload must not dismiss a newer conflict, even in the same controller.
        if (phase === "reload") {
          f.server.bumpRemoteRevision("Second remote edit");
          page.getByRole("button", { name: "Save" }).click();
          await page.findByRole("button", { name: "Reload profile" });
        }
        await held.finish();
        const draft = page.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
        expect(draft.value).toBe("Second draft");
        expect(draft.disabled).toBe(phase === "reload");
        expect(page.queryByText(/Remove the unavailable picture/)).toBeNull();
        expect(!!page.queryByRole("button", { name: "Reload profile" })).toBe(phase === "reload");
        expect(page.queryByRole("button", { name: "Check save status" })).toBeNull();
        expect(f.profileHost().textContent).toContain("Other member");
        expect(f.onProfileSaved).not.toHaveBeenCalled();
        expect(f.server.writes.map(({ body }) => body.displayName)).toEqual(
          phase === "receipt" ? [] : phase === "reload" ? ["First draft", "Second draft"] : ["First draft"],
        );
      },
    );
  }

  test("offers Reload profile on 409 and clears the session draft", async () => {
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
    const settings = within(f.settingsHost());
    const conflict = f.server.holdNextBody("put");
    await f.clickButton(editor, "Save");
    await conflict.reading;
    settings.getByRole("button", { name: "Close" }).click();
    await settings.findByRole("button", { name: "Edit profile" });
    await conflict.finish();
    settings.getByRole("button", { name: "Edit profile" }).click();
    const reload = await settings.findByRole("button", { name: "Reload profile" });
    expect((settings.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement).value)
      .toBe("Stale Draft");
    expect(f.server.writes).toHaveLength(1);
    expect(f.onProfileSaved).not.toHaveBeenCalled();
    const staleSave = settings.getByRole("button", { name: "Save" });
    expect((staleSave as HTMLButtonElement).disabled).toBe(true);

    f.server.bumpRemoteRevision("Server Name");
    reload.click();
    await vi.waitFor(() => {
      expect(f.profileHost().textContent).toContain("Server Name");
    });

    // Reload replaces the old form. Change the connected input before switching.
    const currentInput = await settings.findByRole("textbox", {
      name: /^Name/,
    }) as HTMLInputElement;
    expect(currentInput.value).toBe("Server Name");
    expect(currentInput.disabled).toBe(false);
    const freshSave = settings.getByRole("button", { name: "Save" });
    expect((freshSave as HTMLButtonElement).disabled).toBe(false);
    expect(settings.queryByRole("button", { name: "Reload profile" })).toBeNull();
    expect(settings.queryByText("This changed. Reload to continue.")).toBeNull();
    expect(f.onProfileSaved).not.toHaveBeenCalled();
    await f.setInputValue(currentInput, "Private Unsaved Draft");
    settings.getByRole("button", { name: "Close" }).click();
    await within(document.body).findByRole("dialog", { name: "Discard your changes?" });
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
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
  });
});

describe("Returned profile replacement warning and confirmation", () => {
  test(
    "warns which hidden fields will be replaced, requires deliberate confirmation, preserves drafts on Keep editing and Close, and clears after confirmed save",
    async () => {
      const f = mountSettingsAndProfile(
        {
          publicMedia: false,
          initialProfile: {
            revision: 2,
            displayName: null,
            bio: null,
            avatarRef: null,
            coverRef: null,
            returnHeld: true,
          },
        },
      );
      const ui = within(f.settingsHost());

      const edit = await ui.findByRole("button", { name: "Edit profile" });
      edit.click();
      await ui.findByRole("textbox", { name: /^Name/ });

      const editor = await vi.waitFor(() => {
        const node = f.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
        expect(node).not.toBeNull();
        return node!;
      });

      const warning = editor.querySelector<HTMLElement>("[data-return-held-warning]");
      expect(warning).not.toBeNull();
      expect(warning!.textContent).toContain("display name, bio, avatar and cover");
      expect(editor.querySelector("[data-return-replace-confirm]")).toBeNull();

      const name = () => ui.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
      const bio = () => ui.getByRole("textbox", { name: /Bio/ }) as HTMLTextAreaElement;

      await f.setInputValue(name(), "Returned Member");
      ui.getByRole("button", { name: "Save" }).click();

      await ui.findByRole("button", { name: "Replace and save" });
      const confirmBox = editor.querySelector<HTMLElement>("[data-return-replace-confirm]")!;
      expect(confirmBox).not.toBeNull();
      expect(confirmBox.textContent).toContain("replace any hidden display name");
      expect(confirmBox.textContent).toContain("clear any hidden bio, avatar and cover");
      expect(f.server.writes).toHaveLength(0);
      expect(f.onProfileSaved).not.toHaveBeenCalled();

      // Submitting the form again (e.g. pressing Enter) must not bypass deliberate confirmation.
      name().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(f.server.writes).toHaveLength(0);

      // Keep editing dismisses confirmation with no writes and preserves drafts.
      ui.getByRole("button", { name: "Keep editing" }).click();
      await vi.waitFor(() => {
        expect(editor.querySelector("[data-return-replace-confirm]")).toBeNull();
      });
      expect(name().value).toBe("Returned Member");
      expect(f.server.writes).toHaveLength(0);

      // Editing a field after opening confirmation resets confirmation until Save is clicked again.
      ui.getByRole("button", { name: "Save" }).click();
      await ui.findByRole("button", { name: "Replace and save" });
      await f.setInputValue(bio(), "Fresh returned bio");
      expect(editor.querySelector("[data-return-replace-confirm]")).toBeNull();
      expect(f.server.writes).toHaveLength(0);

      ui.getByRole("button", { name: "Save" }).click();
      await ui.findByRole("button", { name: "Replace and save" });
      expect(editor.querySelector("[data-return-replace-confirm]")!.textContent).toContain(
        "replace any hidden display name and bio",
      );
      expect(editor.querySelector("[data-return-replace-confirm]")!.textContent).toContain(
        "clear any hidden avatar and cover",
      );
      expect(f.server.writes).toHaveLength(0);

      // Close asks first. Keep leaves the draft and its confirmation as they were.
      ui.getByRole("button", { name: "Close" }).click();
      const question = await within(document.body).findByRole("dialog", { name: "Discard your changes?" });
      within(question).getByRole("button", { name: "Keep" }).click();
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await ui.findByRole("button", { name: "Replace and save" });
      expect(name().value).toBe("Returned Member");
      expect(bio().value).toBe("Fresh returned bio");
      expect(f.server.writes).toHaveLength(0);

      ui.getByRole("button", { name: "Replace and save" }).click();
      await ui.findByText("Profile saved.");

      expect(f.server.writes).toHaveLength(1);
      expect(f.server.writes[0]!.body).toMatchObject({
        expectedRevision: 2,
        displayName: "Returned Member",
        bio: "Fresh returned bio",
        avatarRef: null,
        coverRef: null,
      });
      expect(f.onProfileSaved).toHaveBeenCalledTimes(1);
      expect(f.profileHost().textContent).toContain("Returned Member");
      expect(f.settingsHost().querySelector("[data-return-held-warning]")).toBeNull();
      expect(f.settingsHost().querySelector("[data-return-replace-confirm]")).toBeNull();

      // Once returnHeld clears, subsequent edits save directly in one click.
      await f.setInputValue(name(), "Follow-up Edit");
      ui.getByRole("button", { name: "Save" }).click();
      await ui.findByText("Profile saved.");
      expect(f.server.writes).toHaveLength(2);
      expect(f.server.writes[1]!.body).toMatchObject({
        expectedRevision: 3,
        displayName: "Follow-up Edit",
        bio: "Fresh returned bio",
      });
    },
  );

  test("warns about a hidden avatar and validates drafts before confirmation", async () => {
    const mediaOnly = mountSettingsAndProfile({
      publicMedia: false,
      initialProfile: {
        revision: 3,
        displayName: "Visible Name",
        bio: null,
        avatarRef: null,
        coverRef: "/api/public/profile-media/cover-1.png",
        returnHeld: true,
      },
    });
    const ui = within(mediaOnly.settingsHost());
    (await ui.findByRole("button", { name: "Edit profile" })).click();
    await ui.findByRole("textbox", { name: /^Name/ });
    const editor = await vi.waitFor(() => {
      const node = mediaOnly.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });

    const warning = editor.querySelector<HTMLElement>("[data-return-held-warning]")!;
    expect(warning.textContent).toContain("avatar");
    expect(warning.textContent).not.toContain("display name");
    expect(warning.textContent).not.toContain("bio");
    expect(warning.textContent).not.toContain("cover");

    // Validation errors block confirmation with zero writes.
    const name = ui.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await mediaOnly.setInputValue(name, "a".repeat(81));
    ui.getByRole("button", { name: "Save" }).click();
    await vi.waitFor(() => {
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("80");
    });
    expect(editor.querySelector("[data-return-replace-confirm]")).toBeNull();
    expect(mediaOnly.server.writes).toHaveLength(0);

    await mediaOnly.setInputValue(name, "Visible Name");
    ui.getByRole("button", { name: "Save" }).click();
    await ui.findByRole("button", { name: "Replace and save" });
    const confirmBox = editor.querySelector<HTMLElement>("[data-return-replace-confirm]")!;
    expect(confirmBox.textContent).toContain("Replace hidden avatar?");
    expect(confirmBox.textContent).toContain("clear any hidden avatar");
    expect(confirmBox.textContent).not.toContain("cover");
    expect(mediaOnly.server.writes).toHaveLength(0);

    // Changing a visible picture resets confirmation until Save is clicked again.
    ui.getByRole("button", { name: "Replace and save" }).click();
    const remove = await ui.findByRole("button", { name: "Remove cover" });
    expect(mediaOnly.server.writes).toHaveLength(1);
    ui.getByRole("button", { name: "Save" }).click();
    await ui.findByRole("button", { name: "Replace and save" });
    remove.click();
    await ui.findByRole("button", { name: "Keep cover" });
    expect(editor.querySelector("[data-return-replace-confirm]")).toBeNull();
    expect(mediaOnly.server.writes).toHaveLength(1);
  });

  test("warns about hidden text and cover when the avatar is visible", async () => {
    const textAndCover = mountSettingsAndProfile({
      publicMedia: true,
      initialProfile: {
        revision: 3,
        displayName: null,
        bio: null,
        avatarRef: "/api/public/profile-media/avatar-1.png",
        coverRef: null,
        returnHeld: true,
      },
    });
    const ui2 = within(textAndCover.settingsHost());
    (await ui2.findByRole("button", { name: "Edit profile" })).click();
    await ui2.findByRole("textbox", { name: /^Name/ });
    const editor2 = await vi.waitFor(() => {
      const node = textAndCover.settingsHost().querySelector<HTMLElement>("[data-profile-editor]");
      expect(node).not.toBeNull();
      return node!;
    });
    const warning2 = editor2.querySelector<HTMLElement>("[data-return-held-warning]")!;
    expect(warning2.textContent).toContain("display name, bio and cover");
    expect(warning2.textContent).not.toContain("avatar");
    ui2.getByRole("button", { name: "Save" }).click();
    await ui2.findByRole("button", { name: "Replace and save" });
    const confirmBox2 = editor2.querySelector<HTMLElement>("[data-return-replace-confirm]")!;
    expect(confirmBox2.textContent).toContain("clear any hidden display name, bio and cover");
    expect(confirmBox2.textContent).not.toContain("avatar");
    expect(textAndCover.server.writes).toHaveLength(0);
  });

  test("updates the warning after a still-held conflict reload and isolates account changes", async () => {
    const conflictFixture = mountSettingsAndProfile(
      {
        publicMedia: true,
        failNextPutWith: "conflict",
        initialProfile: {
          revision: 2,
          displayName: null,
          bio: null,
          avatarRef: null,
          coverRef: null,
          returnHeld: true,
        },
      },
    );
    const conflictUi = within(conflictFixture.settingsHost());
    (await conflictUi.findByRole("button", { name: "Edit profile" })).click();
    await conflictUi.findByRole("textbox", { name: /^Name/ });
    const conflictName = () =>
      conflictUi.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await conflictFixture.setInputValue(conflictName(), "Stale Return Draft");
    conflictUi.getByRole("button", { name: "Save" }).click();
    (await conflictUi.findByRole("button", { name: "Replace and save" })).click();

    const reload = await conflictUi.findByRole("button", { name: "Reload profile" });
    expect(conflictFixture.settingsHost().querySelector("[data-return-replace-confirm]")).toBeNull();
    expect(conflictName().value).toBe("Stale Return Draft");
    expect(conflictName().disabled).toBe(true);
    expect(conflictFixture.server.writes).toHaveLength(1);

    // Remote revision still holds avatar, while text and cover are now visible.
    conflictFixture.server.bumpRemoteRevision("Partially Released", {
      bio: null,
      avatarRef: null,
      coverRef: "/api/public/profile-media/cover-1.png",
      returnHeld: true,
    });
    reload.click();
    await vi.waitFor(() => expect(conflictName().value).toBe("Partially Released"));
    expect(conflictName().disabled).toBe(false);
    const updatedWarning = conflictFixture.settingsHost().querySelector("[data-return-held-warning]")!;
    expect(updatedWarning.textContent).toContain("avatar");
    expect(updatedWarning.textContent).not.toContain("display name");
    conflictUi.getByRole("button", { name: "Save" }).click();
    await conflictUi.findByRole("button", { name: "Replace and save" });
    expect(conflictFixture.server.writes).toHaveLength(1);

    // Account switch to a fresh owner clears the editor, warning, and confirmation with zero extra writes.
    conflictFixture.server.switchAccount(authorB, "private-account-b");
    conflictFixture.setIdentity({
      authorId: authorB,
      csrf: "csrf-token-b",
      scopeKey: "scope-b",
    });
    await vi.waitFor(() => {
      expect(conflictFixture.settingsHost().querySelector("[data-profile-editor]")).toBeNull();
      expect(conflictFixture.settingsHost().textContent).toContain("Other member");
    });
    (await conflictUi.findByRole("button", { name: "Edit profile" })).click();
    await conflictUi.findByRole("textbox", { name: /^Name/ });
    expect(conflictFixture.settingsHost().querySelector("[data-return-held-warning]")).toBeNull();
    expect(conflictFixture.settingsHost().querySelector("[data-return-replace-confirm]")).toBeNull();
    await conflictFixture.setInputValue(conflictName(), "Fresh Owner Edit");
    conflictUi.getByRole("button", { name: "Save" }).click();
    await conflictUi.findByText("Profile saved.");
    expect(conflictFixture.server.writes).toHaveLength(2);
  });

  test("restores direct saves when a conflict reload clears the hold", async () => {
    const clearedFixture = mountSettingsAndProfile(
      {
        publicMedia: false,
        failNextPutWith: "conflict",
        initialProfile: {
          revision: 2,
          displayName: null,
          bio: null,
          avatarRef: null,
          coverRef: null,
          returnHeld: true,
        },
      },
    );
    const clearedUi = within(clearedFixture.settingsHost());
    (await clearedUi.findByRole("button", { name: "Edit profile" })).click();
    await clearedUi.findByRole("textbox", { name: /^Name/ });
    const clearedName = () =>
      clearedUi.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await clearedFixture.setInputValue(clearedName(), "Stale Held Draft");
    clearedUi.getByRole("button", { name: "Save" }).click();
    (await clearedUi.findByRole("button", { name: "Replace and save" })).click();
    const clearedReload = await clearedUi.findByRole("button", { name: "Reload profile" });
    clearedFixture.server.bumpRemoteRevision("Replaced Elsewhere", {
      bio: null,
      avatarRef: null,
      coverRef: null,
      returnHeld: undefined,
    });
    clearedReload.click();
    await vi.waitFor(() => expect(clearedName().value).toBe("Replaced Elsewhere"));
    expect(clearedFixture.settingsHost().querySelector("[data-return-held-warning]")).toBeNull();
    expect(clearedFixture.settingsHost().querySelector("[data-return-replace-confirm]")).toBeNull();
    await clearedFixture.setInputValue(clearedName(), "Direct After Reload");
    clearedUi.getByRole("button", { name: "Save" }).click();
    await clearedUi.findByText("Profile saved.");
    expect(clearedFixture.server.writes).toHaveLength(2);
  });

  test("recovers a confirmed replacement from its receipt after a lost reply", async () => {
    const retryFixture = mountSettingsAndProfile(
      {
        publicMedia: false,
        failNextPutWith: "network-after-commit",
        initialProfile: {
          revision: 2,
          displayName: null,
          bio: null,
          avatarRef: null,
          coverRef: null,
          returnHeld: true,
        },
      },
    );
    const retryUi = within(retryFixture.settingsHost());
    const retryEdit = await retryUi.findByRole("button", { name: "Edit profile" });
    retryEdit.click();
    await retryUi.findByRole("textbox", { name: /^Name/ });
    const retryName = () =>
      retryUi.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await retryFixture.setInputValue(retryName(), "Recovered Returned Name");
    retryUi.getByRole("button", { name: "Save" }).click();
    (await retryUi.findByRole("button", { name: "Replace and save" })).click();

    await retryUi.findByRole("button", { name: "Check save status" });
    expect(retryFixture.settingsHost().querySelector("[data-return-replace-confirm]")).toBeNull();
    expect(retryName().value).toBe("Recovered Returned Name");
    expect(retryName().disabled).toBe(true);
    expect(retryFixture.server.writes).toHaveLength(1);

    retryUi.getByRole("button", { name: "Close" }).click();
    await vi.waitFor(() => expect(document.activeElement).toBe(retryEdit));
    retryEdit.click();
    await retryUi.findByRole("textbox", { name: /^Name/ });
    (await retryUi.findByRole("button", { name: "Check save status" })).click();

    await retryUi.findByText("Profile saved.");
    expect(retryFixture.server.writes).toHaveLength(1);
    expect(retryFixture.server.receiptReads).toBeGreaterThanOrEqual(2);
    expect(retryFixture.onProfileSaved).toHaveBeenCalledTimes(1);
    expect(retryFixture.profileHost().textContent).toContain("Recovered Returned Name");
    expect(retryFixture.settingsHost().querySelector("[data-return-held-warning]")).toBeNull();
  });
});
