// Actual source with offline HTTP fixtures.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import { ProfileRecoveryInput } from "./profile-recovery-inputs.tsx";
const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});
function mount(failureAt: "owner" | "receipt", status: number, body: string) {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <ProfileRecoveryInput
          failureAt={failureAt}
          status={status}
          body={body}
        />
      ),
      host,
    ),
  );
  return {
    host,
    state: () => host.querySelector<HTMLElement>("[data-profile-recovery]")!,
    click: (text: string) => {
      const button = [...host.querySelectorAll("button")].find(
        (button) => button.textContent === text,
      );
      expect(button).toBeDefined();
      button!.click();
    },
  };
}
test.each([401, 403])(
  "actual ownerAccountId and source Profile mask non-JSON %s",
  async (status) => {
    const { host, state, click } = mount(
      "owner",
      status,
      "<html>Sign in</html>",
    );
    await vi.waitFor(() => expect(state().dataset.ownerPresent).toBe("true"));
    expect(host.querySelector("[data-profile-layout]")).not.toBeNull();
    click("Fixture lose owner authority");
    await vi.waitFor(() =>
      expect(state().dataset.view).toBe(
        status === 401 ? "anonymous" : "unavailable",
      ),
    );
    expect(state().dataset.ownerPresent).toBe("false");
    expect(host.querySelector("[data-profile-layout]")).toBeNull();
    expect(host.textContent).not.toContain("private-fixture-account");
    if (status === 403) {
      const unavailable = host.querySelector(
        '[data-persona-profile-state="unavailable"]',
      );
      expect(unavailable).not.toBeNull();
      const settings = [...unavailable!.querySelectorAll("a")].filter(
        (link) => link.textContent?.trim() === "Settings",
      );
      expect(settings).toHaveLength(1);
      const destination = new URL(settings[0]!.href);
      expect(destination.origin).toBe(location.origin);
      expect(destination.pathname).toBe("/");
      expect(destination.search).toBe(location.search);
      expect(destination.hash).toBe("#/settings");
    }
    click("Fixture restore authority");
    await vi.waitFor(() => expect(state().dataset.ownerPresent).toBe("true"));
  },
);
test.each([
  [429, '{"error":"rate_limited"}'],
  [401, "<html>Sign in</html>"],
  [403, ""],
] as const)(
  "mounted lost ACK/receipt %s retains recovery and blocks another write",
  async (status, body) => {
    const { host, state, click } = mount("receipt", status, body);
    await vi.waitFor(() => expect(state().dataset.ownerPresent).toBe("true"));
    click("Fixture save");
    await vi.waitFor(() => expect(state().dataset.mutation).toBe("unknown"));
    click("Fixture retry receipt");
    await vi.waitFor(() => expect(state().dataset.receiptReads).toBe("2"));
    await vi.waitFor(() => expect(state().dataset.mutation).toBe("unknown"));
    if (status === 401 || status === 403) {
      await vi.waitFor(() =>
        expect(state().dataset.ownerPresent).toBe("false"),
      );
      expect(host.querySelector("[data-profile-layout]")).toBeNull();
    }
    click("Fixture attempt new save");
    await vi.waitFor(() =>
      expect(state().dataset.secondSaveBlocked).toBe("true"),
    );
    expect(state().dataset.saves).toBe("1");
    click("Fixture restore authority");
    await vi.waitFor(() => expect(state().dataset.mutation).toBe("idle"));
    expect(state().dataset.saves).toBe("1");
    expect(state().dataset.ownerPresent).toBe("true");
    expect(host.textContent).toContain("Fixture profile");
    expect(host.textContent).not.toContain("private-fixture-account");
  },
);

test("disposed profile accessors no longer expose owner state or a client", async () => {
  let profile!: CommunityProfileIntegration;
  const host = document.createElement("div");
  const dispose = render(() => (
    <ProfileRecoveryInput failureAt="owner" status={401} body=""
      onMount={(integration) => { profile = integration; }} />
  ), host);
  try {
    await vi.waitFor(() => expect(profile.ownerAccountId()).toBe("private-fixture-account"));
    expect(profile.client()).toBeDefined();
  } finally {
    dispose();
  }
  expect(profile.ownerAccountId()).toBeUndefined();
  expect(profile.state().view.kind).toBe("loading");
  expect(profile.client()).toBeUndefined();
  expect(profile.controller()).toBeUndefined();
});
