// Mounted DanceReviewPage proofs over canonical private V2 fixture + real
// createDanceClient + durable command storage: 409 dance_offer_closed durable
// settlement & submit copy, Resume + passive remount without POST, Keep private
// failure & success, 5xx/ambiguous non-settlement, and separate-mount withdraw
// & visibility non-submit isolation.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { danceCaptureV2Fixture } from "../../../test/fixtures/dance-capture-v2.ts";
import { createDanceClient, DanceClientError } from "../src/dance/client.ts";
import { hasDanceExpiredOutcome } from "../src/dance/journal.ts";
import { captureTarget, danceTargetKey } from "../src/dance/source/ports.ts";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { simulatedCommandStorage } from "./dance-command-storage.ts";
import { privateV2SettledReview } from "./dance-private-v2-fixtures.ts";
import {
  mediaFixture,
  simulatedJourneyStore,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const disposers: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function waitFor(predicate: () => boolean, label: string, maxTurns = 80) {
  for (let i = 0; i < maxTurns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function mountPage(
  source: ReturnType<typeof simulatedSource>["ports"],
  opts: { reviewId?: string; onBack?: () => void } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <DanceReviewPage
        source={source}
        reviewId={opts.reviewId}
        songLabel="Fixture song"
        onBack={opts.onBack ?? (() => {})}
        onAccessLost={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  const unmount = () => {
    const idx = disposers.indexOf(dispose);
    if (idx >= 0) disposers.splice(idx, 1);
    dispose();
    host.remove();
  };
  return { host, button, unmount };
}

/** Canonical V2 private take matching dance-private-completion.test.ts:20-115. */
async function setupDurablePrivateV2Take(
  responseForReviews: () => Response | Promise<Response>,
) {
  const f = danceCaptureV2Fixture(),
    template = f.privateCapture;
  const target = captureTarget(template),
    scope = {
      ...target,
      sessionKey: "offer-closed-review-session",
      profileLabel: "Your profile",
    };
  const consent = {
    accepted: true as const,
    version: "private-done-fixture/2",
    termsHash: template.termsHash,
    publicityPolicyHash: f.publicityPolicyHash,
  };
  const commands = simulatedCommandStorage(),
    journal = commands.journal(),
    commandScope = {
      communityId: scope.communityId,
      accountId: scope.accountId,
    };
  const journey = simulatedJourneyStore(),
    model = simulatedSource();
  let reviewPostCount = 0;
  let captureAccessCalls = 0;
  const client = createDanceClient({
    ...commandScope,
    csrf: "private-csrf",
    isCurrent: () => true,
    journal,
    captureProfile: {
      version: "pirate.dance-capture-request/2",
      target: {
        communityId: scope.communityId,
        songKey: scope.songKey,
        songRevision: scope.songRevision,
        audioSha256: scope.audioSha256,
        reference: scope.reference,
        offerId: scope.offerId,
      },
      publication: { kind: "private" },
    },
    fetcher: (async (url, init) => {
      const path = String(url);
      if (init?.method === "POST" && path.endsWith("/captures")) {
        const body = JSON.parse(String(init.body));
        return Response.json({
          ...template,
          consent: {
            ...consent,
            receiptId: body.commandId,
            accountId: scope.accountId,
            captureId: template.captureId,
            captureHash: template.captureHash,
            acceptedAtMs: template.reservedAtMs + 1,
          },
        });
      }
      if (init?.method === "POST" && path.endsWith("/reviews")) {
        reviewPostCount++;
        return responseForReviews();
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    }) as typeof fetch,
  });

  const command = await client.prepareCapture!(
    danceTargetKey(scope),
    scope.songKey,
    scope.offerId,
    scope.reference?.id ?? null,
    consent,
  );
  const capture = (await client.dispatchPrepared!(command)) as typeof template;
  await client.acknowledgeRecovery(command.commandId);
  const status = mediaFixture(capture),
    digest = status.ready!.recordingSha256;
  await journey.store.exclusive(scope, () => {}, (h) =>
    h.save({
      capture,
      captureUnknown: false,
      commands: { capture: command },
      upload: {
        requestId: "private-upload-original",
        recordingSha256: digest,
        bytes: 1000,
        mediaId: status.id,
        put: "acknowledged",
        status,
      },
      submission: "none",
      terminal: null,
    }),
  );

  const ports = {
    ...model.ports,
    scope,
    currentScope: () => scope,
    client,
    journal: journey.store,
    nowMs: () => capture.reservedAtMs + 100,
    consent: {
      ...consent,
      text: "Private completion fixture terms",
      admission: "admitted" as const,
    },
    captureAccess: async () => {
      captureAccessCalls++;
    },
    media: {
      ...model.ports.media,
      status: async () => status,
    },
  };
  return {
    ports,
    scope,
    client,
    getReviewPostCount: () => reviewPostCount,
    getCaptureAccessCalls: () => captureAccessCalls,
  };
}

function setupAwaitingPrivateV2Review(code: "dance_offer_closed" | "dance_fence_changed") {
  const v2 = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: false,
    releaseState: "private_kept",
  });
  const target = captureTarget(v2.capture),
    scope = {
      ...target,
      sessionKey: "awaiting-v2-session",
      profileLabel: "Your profile",
    };
  const pendingReview = {
    ...v2.review,
    state: "awaiting_review" as const,
    decision: null,
    canonical: null,
    publicationChoice: {
      showPubliclyIfPassed: false,
      revision: 1,
      closed: false,
      releaseState: "not_applicable" as const,
      releasedMediaId: null,
      reason: null,
    },
  };
  const model = simulatedSource();
  let visibilityCalls = 0;
  let withdrawCalls = 0;
  const ports = {
    ...model.ports,
    scope,
    currentScope: () => scope,
    nowMs: () => v2.capture.reservedAtMs + 100,
    client: {
      ...model.ports.client,
      observe: async () => pendingReview as never,
      updateVisibility: async () => {
        visibilityCalls++;
        throw new DanceClientError(code, false, 409, false);
      },
      withdraw: async () => {
        withdrawCalls++;
        throw new DanceClientError(code, false, 409, false);
      },
    },
  };
  return {
    ports,
    reviewId: pendingReview.reviewId,
    getVisibilityCalls: () => visibilityCalls,
    getWithdrawCalls: () => withdrawCalls,
  };
}

test("submit 409 dance_offer_closed durably settles, and Keep private proves failure then success", async () => {
  const { ports, scope, client, getCaptureAccessCalls, getReviewPostCount } =
    await setupDurablePrivateV2Take(() =>
      Response.json(
        { keptPrivately: true, error: "dance_offer_closed" },
        { status: 409 },
      ),
    );
  const origReset = ports.client.resetDefiniteCapture!;
  let failResetOnce = true;
  let resetCalls = 0;
  ports.client.resetDefiniteCapture = async (captureId?: string) => {
    resetCalls++;
    if (failResetOnce) {
      failResetOnce = false;
      throw new Error("SIMULATED_close_failed");
    }
    return origReset(captureId);
  };
  let backCalls = 0;
  const { host, button } = mountPage(ports, { onBack: () => backCalls++ });

  await waitFor(() => Boolean(button("Submit for review")), "Submit button");
  button("Submit for review")!.click();
  await waitFor(
    () =>
      Boolean(
        host.textContent?.includes(
          "Offer closed. Your dance wasn’t submitted.",
        ),
      ),
    "offer closed notice",
  );
  expect(button("Submit for review")).toBeUndefined();
  expect(button("Resume submission")).toBeUndefined();
  expect(button("Keep private")).toBeTruthy();

  const entry = await ports.journal.read(scope, () => {});
  expect(entry.submission).toBe("none");
  expect(entry.terminal).toBe("expired");
  expect(entry.commands?.submit).toBeTruthy();
  expect(hasDanceExpiredOutcome(entry.commands!.submit!)).toBe(true);
  expect(await client.retained!()).toBeNull();

  // Firing visibilitychange and online events while expired must not clear notice or re-send.
  const accessBeforeEvents = getCaptureAccessCalls();
  const postsBeforeEvents = getReviewPostCount();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(host.textContent).toContain(
    "Offer closed. Your dance wasn’t submitted.",
  );
  expect(getCaptureAccessCalls()).toBe(accessBeforeEvents);
  expect(getReviewPostCount()).toBe(postsBeforeEvents);

  // First Keep private click fails reset and names "Keep private" in notice.
  button("Keep private")!.click();
  await waitFor(
    () =>
      Boolean(
        host.textContent?.includes(
          "Still private. Try Keep private again.",
        ),
      ),
    "Keep private retry notice",
  );
  expect(resetCalls).toBe(1);
  expect(backCalls).toBe(0);

  // Second Keep private click succeeds, runs resetDefiniteCapture, and calls onBack.
  button("Keep private")!.click();
  await waitFor(() => backCalls === 1, "onBack after Keep private success");
  expect(resetCalls).toBe(2);
  expect((await ports.journal.read(scope, () => {})).capture).toBeNull();
});

test("mounted Resume settles 409 dance_offer_closed, passive remount shows closure without POST or captureAccess, and Keep private closes", async () => {
  let attempt = 0;
  const {
    ports,
    scope,
    getReviewPostCount,
    getCaptureAccessCalls,
  } = await setupDurablePrivateV2Take(() => {
    attempt++;
    if (attempt === 1) {
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
    return Response.json(
      { keptPrivately: true, error: "dance_offer_closed" },
      { status: 409 },
    );
  });
  const first = mountPage(ports);
  await waitFor(
    () => Boolean(first.button("Submit for review")),
    "initial Submit button",
  );
  first.button("Submit for review")!.click();
  await waitFor(
    () => Boolean(first.button("Resume submission")),
    "Resume submission after 503",
  );
  expect(first.host.textContent).toContain(
    "Your submission needs confirmation. Resume to continue.",
  );

  // Explicit Resume hits 409 dance_offer_closed and settles cleanly.
  first.button("Resume submission")!.click();
  await waitFor(
    () =>
      Boolean(
        first.host.textContent?.includes(
          "Offer closed. Your dance wasn’t submitted.",
        ),
      ),
    "Resume offer closed notice",
  );
  expect(first.button("Resume submission")).toBeUndefined();
  expect(getReviewPostCount()).toBe(2);
  const accessBeforeRemount = getCaptureAccessCalls();
  first.unmount();

  // Passive remount observes preserved terminal outcome with neutral closure copy
  // (never fabricating "stays private" without fresh retention proof), zero POST,
  // zero captureAccess, while still permitting exact local Keep private completion.
  let backCalls = 0;
  const remounted = mountPage(ports, { onBack: () => backCalls++ });
  await waitFor(
    () => Boolean(remounted.host.textContent?.includes("Offer closed. Your dance wasn’t submitted.")),
    "remount neutral closure notice",
  );
  expect(remounted.host.textContent).not.toContain("stays private");
  expect(getReviewPostCount()).toBe(2);
  expect(getCaptureAccessCalls()).toBe(accessBeforeRemount);
  expect(remounted.button("Submit for review")).toBeUndefined();
  expect(remounted.button("Resume submission")).toBeUndefined();
  expect(remounted.button("Check again")).toBeUndefined();
  expect(remounted.button("Keep private")).toBeTruthy();

  // Successful Keep private on remount closes terminal and navigates back.
  remounted.button("Keep private")!.click();
  await waitFor(() => backCalls === 1, "onBack after remount Keep private");
  expect((await ports.journal.read(scope, () => {})).capture).toBeNull();
});

test("remount control for keptPrivately=false uses neutral closure copy and still allows exact local Keep private completion", async () => {
  const { ports, scope, getReviewPostCount, getCaptureAccessCalls } =
    await setupDurablePrivateV2Take(() =>
      Response.json(
        { keptPrivately: false, error: "dance_offer_closed" },
        { status: 409 },
      ),
    );
  const first = mountPage(ports);
  await waitFor(() => Boolean(first.button("Submit for review")), "Submit button");
  first.button("Submit for review")!.click();
  await waitFor(
    () => Boolean(first.host.textContent?.includes("Offer closed. Your dance wasn’t submitted.")),
    "neutral offer closed notice on keptPrivately=false",
  );
  expect(first.host.textContent).not.toContain("stays private");
  expect(first.host.textContent).not.toContain("Saved privately");
  expect(first.host.textContent).toContain("Not submitted");
  const accessBefore = getCaptureAccessCalls();
  first.unmount();

  const origReset = ports.client.resetDefiniteCapture!;
  let failResetOnce = true;
  let resetCalls = 0;
  ports.client.resetDefiniteCapture = async (captureId?: string) => {
    resetCalls++;
    if (failResetOnce) {
      failResetOnce = false;
      throw new Error("SIMULATED_remount_close_failed");
    }
    return origReset(captureId);
  };

  let backCalls = 0;
  const remounted = mountPage(ports, { onBack: () => backCalls++ });
  await waitFor(
    () => Boolean(remounted.host.textContent?.includes("Offer closed. Your dance wasn’t submitted.")),
    "remount neutral notice for keptPrivately=false",
  );
  expect(remounted.host.textContent).not.toContain("stays private");
  expect(remounted.host.textContent).not.toContain("Saved privately");
  expect(getReviewPostCount()).toBe(1);
  expect(getCaptureAccessCalls()).toBe(accessBefore);
  expect(remounted.button("Keep private")).toBeTruthy();

  // First Keep private click fails reset: neutral retry notice, no "saved" claim, no navigation.
  remounted.button("Keep private")!.click();
  await waitFor(
    () =>
      Boolean(
        remounted.host.textContent?.includes(
          "That didn’t work. Try again.",
        ),
      ),
    "neutral Keep private retry notice",
  );
  expect(remounted.host.textContent).not.toContain("saved");
  expect(resetCalls).toBe(1);
  expect(backCalls).toBe(0);

  // Second Keep private click succeeds and closes exact local capture.
  remounted.button("Keep private")!.click();
  await waitFor(() => backCalls === 1, "onBack after keptPrivately=false Keep private");
  expect(resetCalls).toBe(2);
  expect((await ports.journal.read(scope, () => {})).capture).toBeNull();
});

test("500 with code dance_offer_closed and 409 dance_fence_changed stay ambiguous and never show Not submitted", async () => {
  for (const reply of [
    () => Response.json({ error: "dance_offer_closed" }, { status: 500 }),
    () =>
      Response.json(
        { keptPrivately: true, error: "dance_fence_changed" },
        { status: 409 },
      ),
  ]) {
    const { ports, scope, client } = await setupDurablePrivateV2Take(reply);
    const { host, button, unmount } = mountPage(ports);
    await waitFor(() => Boolean(button("Submit for review")), "Submit button");
    button("Submit for review")!.click();
    await waitFor(
      () => Boolean(button("Resume submission")),
      "Resume button on ambiguous error",
    );

    expect(host.textContent).not.toContain("Not submitted");
    expect(host.textContent).not.toContain("was not submitted");
    expect(host.textContent).not.toContain("wasn’t submitted");
    expect(host.textContent).toContain(
      "Your submission needs confirmation. Resume to continue.",
    );
    const entry = await ports.journal.read(scope, () => {});
    expect(entry.submission).toBe("unknown");
    expect(entry.terminal).toBeNull();
    expect(await client.retained!()).toBeTruthy();
    unmount();
  }
});

test("visibility error on an existing private V2 submission never shows Not submitted copy", async () => {
  for (const code of ["dance_offer_closed", "dance_fence_changed"] as const) {
    const { ports, reviewId, getVisibilityCalls } =
      setupAwaitingPrivateV2Review(code);
    const { host, unmount } = mountPage(ports, { reviewId });
    await waitFor(
      () =>
        Boolean(host.querySelector("button[data-dance-pending-video-switch]")),
      "pending visibility switch",
    );
    host
      .querySelector<HTMLButtonElement>(
        "button[data-dance-pending-video-switch]",
      )!
      .click();
    await waitFor(() => getVisibilityCalls() === 1, "updateVisibility invoked");
    await waitFor(
      () =>
        Boolean(
          host.textContent?.includes(
            "Your submission needs confirmation. Resume to continue.",
          ),
        ),
      "visibility confirmation notice",
    );
    expect(host.textContent).not.toContain("Not submitted");
    expect(host.textContent).not.toContain("was not submitted");
    expect(host.textContent).not.toContain("wasn’t submitted");
    unmount();
  }
});

test("withdraw error on an existing private V2 submission never shows Not submitted copy", async () => {
  for (const code of ["dance_offer_closed", "dance_fence_changed"] as const) {
    const { ports, reviewId, getWithdrawCalls } =
      setupAwaitingPrivateV2Review(code);
    const { host, button, unmount } = mountPage(ports, { reviewId });
    await waitFor(() => Boolean(button("Cancel review")), "Cancel review");
    const cancelBtn = button("Cancel review")!;
    cancelBtn.click();
    await waitFor(
      () =>
        [...document.body.querySelectorAll("button")].some(
          (c) => c.textContent?.trim() === "Cancel review" && c !== cancelBtn,
        ),
      "confirm cancel modal button",
    );
    const confirmBtn = [...document.body.querySelectorAll("button")].find(
      (c) => c.textContent?.trim() === "Cancel review" && c !== cancelBtn,
    )!;
    confirmBtn.click();
    await waitFor(() => getWithdrawCalls() === 1, "withdraw invoked");
    await waitFor(
      () =>
        Boolean(
          host.textContent?.includes(
            "Your submission needs confirmation. Resume to continue.",
          ),
        ),
      "withdraw confirmation notice",
    );
    expect(host.textContent).not.toContain("Not submitted");
    expect(host.textContent).not.toContain("was not submitted");
    expect(host.textContent).not.toContain("wasn’t submitted");
    unmount();
  }
});

test("passive load of an existing submitted take when observe returns 409 dance_offer_closed never shows Not submitted and keeps showing the submission", async () => {
  const { ports, reviewId } = setupAwaitingPrivateV2Review("dance_offer_closed");
  const origObserve = ports.client.observe!;
  let observeCalls = 0;
  ports.client.observe = async () => {
    observeCalls++;
    if (observeCalls === 1) return origObserve();
    throw new DanceClientError("dance_offer_closed", false, 409, false);
  };

  const { host, button, unmount } = mountPage(ports, { reviewId });
  await waitFor(
    () => Boolean(host.textContent?.includes("Submitted")),
    "initial Submitted state",
  );
  expect(observeCalls).toBe(1);

  // Trigger passive refresh via online event; 2nd observe returns 409 dance_offer_closed.
  window.dispatchEvent(new Event("online"));
  await waitFor(() => observeCalls >= 2, "second observe on passive refresh");
  await waitFor(
    () => Boolean(host.textContent?.includes("Couldn’t check your dance")),
    "non-fatal read refresh notice",
  );
  expect(host.textContent).toContain("Submitted");
  expect(button("Cancel review")).toBeTruthy();
  expect(host.textContent).not.toContain("Not submitted");
  expect(host.textContent).not.toContain("was not submitted");
    expect(host.textContent).not.toContain("wasn’t submitted");
  expect(host.textContent).not.toContain("Offer closed");
  unmount();
});

test("remount without reviewId after 503 then Resume settles newly received 409 and stored durable 409 with immediate Keep private", async () => {
  // Case 1: submit 503 -> unmount before Resume -> remount without reviewId (404 observe)
  // -> Resume receives fresh 409 {keptPrivately:true} -> immediate closure notice + Keep private.
  {
    let attempt = 0;
    const {
      ports,
      scope,
      getReviewPostCount,
      getCaptureAccessCalls,
    } = await setupDurablePrivateV2Take(() => {
      attempt++;
      if (attempt === 1) {
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      return Response.json(
        { keptPrivately: true, error: "dance_offer_closed" },
        { status: 409 },
      );
    });
    const first = mountPage(ports);
    await waitFor(
      () => Boolean(first.button("Submit for review")),
      "initial Submit button",
    );
    first.button("Submit for review")!.click();
    await waitFor(
      () => Boolean(first.button("Resume submission")),
      "Resume offered after 503",
    );
    first.unmount();

    const accessBefore = getCaptureAccessCalls();
    let backCalls = 0;
    const remounted = mountPage(ports, { onBack: () => backCalls++ });
    // The first read is refused here, so the button reads Continue.
    await waitFor(
      () => Boolean(remounted.button("Continue")),
      "Resume offered on remount without reviewId",
    );
    remounted.button("Continue")!.click();
    await waitFor(
      () =>
        Boolean(
          remounted.host.textContent?.includes(
            "Offer closed. Your dance wasn’t submitted.",
          ),
        ),
      "immediate fresh 409 notice after remounted Resume",
    );
    expect(getReviewPostCount()).toBe(2);
    expect(getCaptureAccessCalls()).toBe(accessBefore);
    expect(remounted.button("Resume submission")).toBeUndefined();
    expect(remounted.button("Keep private")).toBeTruthy();

    remounted.button("Keep private")!.click();
    await waitFor(() => backCalls === 1, "Keep private closes after remounted Resume");
    expect((await ports.journal.read(scope, () => {})).capture).toBeNull();
    remounted.unmount();
  }

  // Case 2: durable 409 already in command journal while journey still submission='unknown'
  // -> remount without reviewId -> Resume reconciles stored 409 with 0 extra POST & 0 extra captureAccess
  // -> immediate neutral notice (no "stays private") + working Keep private.
  {
    const {
      ports,
      scope,
      client,
      getReviewPostCount,
      getCaptureAccessCalls,
    } = await setupDurablePrivateV2Take(() =>
      Response.json(
        { keptPrivately: true, error: "dance_offer_closed" },
        { status: 409 },
      ),
    );
    const first = mountPage(ports);
    await waitFor(
      () => Boolean(first.button("Submit for review")),
      "Submit button for stored durable 409 setup",
    );
    first.button("Submit for review")!.click();
    await waitFor(
      () =>
        Boolean(
          first.host.textContent?.includes(
            "Offer closed. Your dance wasn’t submitted.",
          ),
        ),
      "initial 409 settlement",
    );
    first.unmount();

    // Simulate interrupted reconciliation: journal already has durable 409 outcome,
    // while journey was still at submission='unknown' / terminal=null.
    const saved = await ports.journal.read(scope, () => {});
    const submitCmd = saved.commands!.submit!;
    await ports.journal.exclusive(scope, () => {}, async (h) => {
      await h.save({
        submission: "unknown",
        terminal: null,
        commands: { ...saved.commands, submit: { ...submitCmd, outcome: undefined } },
      });
    });

    const postsBefore = getReviewPostCount();
    const accessBefore = getCaptureAccessCalls();
    let backCalls = 0;
    const remounted = mountPage(ports, { onBack: () => backCalls++ });
    await waitFor(
      () => Boolean(remounted.button("Continue")),
      "Resume offered for stored durable 409",
    );
    remounted.button("Continue")!.click();
    await waitFor(
      () =>
        Boolean(
          remounted.host.textContent?.includes("Offer closed. Your dance wasn’t submitted."),
        ),
      "immediate neutral notice from stored durable 409",
    );
    expect(remounted.host.textContent).not.toContain("stays private");
    expect(getReviewPostCount()).toBe(postsBefore);
    expect(getCaptureAccessCalls()).toBe(accessBefore);
    expect(await client.retained!()).toBeNull();
    expect(remounted.button("Keep private")).toBeTruthy();

    remounted.button("Keep private")!.click();
    await waitFor(() => backCalls === 1, "Keep private closes after stored 409 Resume");
    expect((await ports.journal.read(scope, () => {})).capture).toBeNull();
    remounted.unmount();
  }
});
