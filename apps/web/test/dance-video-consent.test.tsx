import { DanceCommunityName, DancePublicationAvailable } from "../src/dance/publication-context.ts";
import { render } from "@solidjs/web";
import { test, expect, vi } from "vitest";
import { PrivateDanceReviewStory } from "./dance-private-review-story-fixtures.tsx";

test("posting a dance that passes is on, and can be turned off before it is sent", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <PrivateDanceReviewStory />, host);
  try {
    const toggle = () =>
      host.querySelector<HTMLButtonElement>(
        '[role=switch][aria-label="Post if it passes"]',
      );
    await vi.waitFor(() =>
      expect(toggle()?.getAttribute("aria-checked")).toBe("true"),
    );
    // The public and permanent disclosure is on the Terms page.
    expect(toggle()!.closest("label")!.textContent!.trim()).toBe("Post if it passes");
    const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(buttons).toContain("Done");
    expect(buttons).not.toContain("Keep private");
    toggle()!.click();
    await vi.waitFor(() =>
      expect(toggle()?.getAttribute("aria-checked")).toBe("false"),
    );
  } finally {
    dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

test("a detached publishing service leaves private review available without public opt-in", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => (
    <DancePublicationAvailable value={() => false}>
      <PrivateDanceReviewStory />
    </DancePublicationAvailable>
  ), host);
  try {
    await vi.waitFor(() => expect(host.textContent).toMatch(/Submit for review/i));
    expect(host.querySelector("[data-dance-video-switch]")).toBeNull();
  } finally {
    dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});
