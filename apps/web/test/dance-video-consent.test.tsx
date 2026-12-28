import { DanceResultPage } from "../src/dance/source/dance-result-page.tsx";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { privateV2SettledReview } from "./dance-private-v2-fixtures.ts";
import { simulatedSource, hash } from "./dance-source-fixtures.ts";
import { DancePublicationAvailable } from "../src/dance/publication-context.ts";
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

for (const held of [false, true]) {
  test(held ? "a held Pass opens its exact review and renews only on tap" : "an ordinary Pass stays closed", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const host = document.createElement("div");
    document.body.append(host);
    const settled = privateV2SettledReview({
      verdict: "pass", showPubliclyIfPassed: true, releaseState: "pending",
    });
    const { review } = settled;
    const token = hash(42);
    if (held) Object.assign(review.publicationChoice, { showPubliclyIfPassed: false, renewalToken: token });
    const { ports } = simulatedSource();
    const scope = { ...ports.scope, ...settled.scope };
    const updateVisibility = vi.fn(async () => ({
      version: review.version, reviewId: review.reviewId, revision: review.revision,
      state: review.state, commandId: "renew", intentId: null,
    }));
    const observe = vi.fn(async (id: string) => {
      expect(id).toBe(review.reviewId);
      return structuredClone(review) as never;
    });
    const source = {
      ...ports, scope, currentScope: () => scope, nowMs: () => review.receipt.trustedSubmittedAtMs + 60_000,
      client: { ...ports.client, observe, updateVisibility },
    };
    const props = { source, reviewId: review.reviewId, onBack: vi.fn(), onSignIn: vi.fn(), onAccessLost: vi.fn() };
    const manage = vi.fn();
    const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
    let dispose = render(() => <DanceResultPage {...props} onManage={manage} />, host);
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("Passed"));
      expect(updateVisibility).not.toHaveBeenCalled();
      if (!held) {
        expect(button("Manage recording")).toBeUndefined();
        return;
      }
      expect(button("Manage recording")).toBeDefined();
      button("Manage recording")!.click();
      expect(manage).toHaveBeenCalledOnce();
      dispose();
      dispose = render(() => <DanceReviewPage {...props} />, host);
      await vi.waitFor(() => expect(button("Post this video publicly")).toBeDefined());
      expect(button("Cancel")).toBeUndefined();
      expect(updateVisibility).not.toHaveBeenCalled();
      button("Post this video publicly")!.click();
      await vi.waitFor(() => expect(updateVisibility).toHaveBeenCalledOnce());
      expect(updateVisibility).toHaveBeenCalledWith(review.reviewId, review.revision, true, expect.anything(), token);
    } finally {
      dispose();
      host.remove();
      vi.unstubAllGlobals();
    }
  });
}
