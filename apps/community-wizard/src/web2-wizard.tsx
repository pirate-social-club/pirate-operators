import { createEffect, createSignal, For, onSettled, Show, Switch, Match } from "solid-js";
import { formatEther, type TypedDataDefinition } from "viem";
import { hashJson } from "../../../packages/community/common.ts";
import {createWeb2MossWindow} from "./web2-moss-window.ts";
import {
  createWeb2WizardClient,
  type Web2Action,
  type Web2Snapshot,
} from "./web2-api.ts";
import { Web2StorageSection, pendingRequest } from "./web2-storage.tsx";
import type { Web2StorageOutcome } from "../server/web2-storage-setup.ts";
import { Web2SpeechSection } from "./web2-speech.tsx";
import type { Web2SpeechOutcome } from "../server/web2-speech-setup.ts";
import { Web2DnsSection } from "./web2-dns.tsx";
// The brand mark asset is copied with provenance from the approved
// community-setup preview design system (@pirate/web-solid-ui
// pirate-brand-mark pattern, logo_ghost_sm.png) and bundled by Vite.
import brandMarkUrl from "./assets/pirate-brand-mark.png?inline";
import type { DnsView } from "../server/web2-dns-setup.ts";

/** Installed composition of the approved Storybook community-setup flow: a
 * name-first screen, the central Addresses and names hub, the server-derived
 * progress rail, and the DNS, media-storage and controller-wallet screens,
 * followed by the real enrollment, installation, registration and publishing
 * continuation. Navigation is browser state, but every completion fact on the
 * rail and every gate derives from the authoritative server snapshot — never
 * from local progress. The community name stays a browser draft until the
 * existing dns-select action submits it together with the hostname. Section
 * actions remain inline inside their owning sections; the footer carries only
 * navigation. */

type Screen = "name" | "hub" | "address" | "hns" | "ens" | "storage" | "wallet";
type ErrorAnchor =
  | "top"
  | "enrollment"
  | "install"
  | "registration"
  | "funding"
  | "publishing"
  | "storage"
  | "dns";

export function Web2Wizard() {
  const api = createWeb2WizardClient();
  const wallet=()=>{
    const signingOrigin=snapshot()?.view.signingOrigin;
    if(!signingOrigin)throw Error("A trusted HTTPS MOSS signing window is unavailable. Keep the paired Wizard on loopback.");
    return createWeb2MossWindow({signingOrigin});
  };
  const [snapshot, setSnapshot] = createSignal<Web2Snapshot>(),
    [error, setError] = createSignal(""),
    [errorAnchor, setErrorAnchor] = createSignal<ErrorAnchor>("top"),
    [busy, setBusy] = createSignal(false);
  const
    [controller, setController] = createSignal(""),
    [owner, setOwner] = createSignal("");
  const [rolesReviewed, setRolesReviewed] = createSignal(false),
    [ownerReviewed, setOwnerReviewed] = createSignal(false),
    [accepted, setAccepted] = createSignal(false),
    [reviewedPlanDigest, setReviewedPlanDigest] = createSignal<string | null>(null),
    [waitingForInstallation, setWaitingForInstallation] = createSignal(false),
    [waitingForPublishing, setWaitingForPublishing] = createSignal(false);
  // Navigation is pure browser state. The community name is a draft here until
  // dns-select persists it with the hostname; afterwards the server selection
  // re-hydrates the display.
  const [screen, setScreen] = createSignal<Screen | null>(null);
  // Media storage management does not end at enrollment: check, rotation and
  // lost-reply recovery stay reachable from the continuation through the same
  // snapshot and actions. The detour is browser-only navigation — returning
  // never resubmits or redoes any enrollment step.
  const [storageDetour, setStorageDetour] = createSignal(false);
  const [nameDraft, setNameDraft] = createSignal("");
  const [nameError, setNameError] = createSignal("");
  const view = () => snapshot()?.view;
  const locked = () => busy() || Boolean(view()?.busy);

  const communityName = () =>
    nameDraft().trim() || view()?.selection?.name || view()?.dns?.selection?.name || "";
  const dnsVerified = () => view()?.dns?.control === "verified";
  const storageSaved = () => view()?.mediaStorage?.state === "saved";

  async function perform(
    work: () => Promise<Web2Snapshot>,
    readOnly = false,
    anchor: ErrorAnchor = "top",
  ) {
    if (busy() || (!readOnly && view()?.busy)) return;
    setBusy(true);
    setError("");
    setErrorAnchor(anchor);
    try {
      setSnapshot(await work());
    } catch (e) {
      setErrorAnchor(anchor);
      setError(
        e instanceof Error
          ? e.message
          : "This step did not complete. Reconcile the original request.",
      );
      try {
        setSnapshot(await api.state());
      } catch {
        /* Retain the original visible state when transport is unavailable. */
      }
    } finally {
      setBusy(false);
    }
  }
  onSettled(() => {
    void perform(() => api.state());
  });
  // When a reloaded tab attaches while a long-running host operation (such as
  // container restart and /api/capabilities verification) is still in flight,
  // poll read-only state without issuing a second action.
  createEffect(
    () => Boolean(view()?.busy && !busy()),
    (shouldPoll) => {
      if (!shouldPoll) return;
      let cancelled = false;
      const timer = window.setInterval(() => {
        if (cancelled || busy()) return;
        void api.state().then((next) => {
          if (!cancelled) setSnapshot(next);
        }).catch(() => {});
      }, 1500);
      return () => {
        cancelled = true;
        window.clearInterval(timer);
      };
    },
  );
  // The first authoritative snapshot derives where an interrupted or restarted
  // session resumes: the earliest incomplete required step. Afterwards the
  // operator owns navigation; enrollment then pins content to the continuation.
  const initialScreen = (v: NonNullable<Web2Snapshot["view"]>): Screen => {
    if (v.selection) return "wallet";
    if (!v.dns?.selection) return "name";
    if (v.dns.control !== "verified") return "address";
    if (v.mediaStorage?.state !== "saved" || pendingRequest()) return "storage";
    return "wallet";
  };
  const activeScreen = (): Screen => {
    const current = screen();
    if (current) return current;
    const v = view();
    return v ? initialScreen(v) : "name";
  };
  // Once enrollment is prepared the flow belongs to the installation,
  // registration and publishing continuation; navigation no longer applies.
  const continuation = () => Boolean(view()?.selection);
  const installRunning = () => view()?.observation?.state === "running";
  const registrationConsumed = () =>
    Boolean(
      view()?.enrollment?.operations.some(
        (op) => op.kind === "registration" && op.state === "consumed",
      ),
    );
  const registrationSectionVisible = () =>
    Boolean(
      view()?.controllerAuthorized &&
        installRunning() &&
        !registrationConsumed(),
    );
  const effectiveErrorAnchor = (): ErrorAnchor => {
    const anchor = errorAnchor();
    if (!continuation()) {
      if (anchor === "dns" && activeScreen() === "address") return "dns";
      if (anchor === "storage" && activeScreen() === "storage") return "storage";
      return "top";
    }
    if (storageDetour()) return anchor === "storage" ? "storage" : "top";
    if (anchor === "install" && view()?.controllerAuthorized) return "install";
    if (anchor === "registration" && registrationSectionVisible())
      return "registration";
    if (anchor === "funding" && registrationConsumed() && view()?.fundingAvailable)
      return "funding";
    if (anchor === "publishing" && registrationConsumed()) return "publishing";
    if (anchor === "enrollment") return "enrollment";
    return "top";
  };
  const sectionError = (anchor: ErrorAnchor) => (
    <Show when={error() && effectiveErrorAnchor() === anchor}>
      <p class="w2-alert" role="alert">
        {error()}
      </p>
    </Show>
  );

  function go(next: Screen) {
    setNameError("");
    setError("");
    setScreen(next);
    requestAnimationFrame(() => {
      document.querySelector(".linux-setup")?.scrollTo(0, 0);
      document.querySelector<HTMLElement>(".linux-setup h1, .linux-setup h2")?.focus?.();
    });
  }
  function submitName() {
    const draft = nameDraft().trim();
    if (!draft) {
      setNameError("Enter a community name.");
      document.getElementById("community-name")?.focus();
      return;
    }
    setNameDraft(draft);
    go("hub");
  }

  const send = async (
    action: Web2Action,
    input: Record<string, unknown> = {},
  ) => {
    const installation =
      action === "installation-prepare" ||
      action === "install" ||
      action === "installation-reselect" ||
      action === "installation-status";
    const publishingAction =
      action === "publishing-attach" || action === "publishing-reconcile";
    if (installation) setWaitingForInstallation(true);
    if (publishingAction) setWaitingForPublishing(true);
    try {
      return await api.send(action, input, snapshot()!);
    } finally {
      if (installation) setWaitingForInstallation(false);
      if (publishingAction) setWaitingForPublishing(false);
    }
  };
  // Storage actions funnel through the same busy serialization and error
  // display as every other step. A thrown reply is unknown, never presumed:
  // the retained request id and the reconcile step sort out what happened.
  async function storageAct(
    action: "storage-save" | "storage-check" | "storage-reconcile",
    input: Record<string, unknown>,
  ): Promise<Web2StorageOutcome | null> {
    let outcome: Web2StorageOutcome | undefined;
    await perform(
      async () => {
        const snap = await send(action, input);
        const reply = snap.view.outcome;
        if (reply && reply.action.startsWith("storage-")) {
          outcome = reply as Web2StorageOutcome;
        }
        return snap;
      },
      false,
      "storage",
    );
    return outcome ?? null;
  }
  async function speechAct(
    action: "speech-save" | "speech-check" | "speech-reconcile",
    input: Record<string, unknown>,
  ): Promise<Web2SpeechOutcome | null> {
    let outcome: Web2SpeechOutcome | undefined;
    await perform(
      async () => {
        const snap = await send(action, input);
        const reply = snap.view.outcome;
        if (reply && reply.action.startsWith("speech-")) {
          outcome = reply as Web2SpeechOutcome;
        }
        return snap;
      },
      false,
      "storage",
    );
    return outcome ?? null;
  }
  // DNS actions carry no secret material and no separate outcome: the journaled
  // dns state inside the refreshed snapshot is the whole reply. Null still
  // means unknown, exactly like storage.
  async function dnsAct(
    action: "dns-select" | "dns-check",
    input: Record<string, unknown>,
  ): Promise<DnsView | null> {
    let dns: DnsView | null | undefined;
    await perform(
      async () => {
        const snap = await send(action, input);
        dns = snap.view.dns;
        return snap;
      },
      false,
      "dns",
    );
    return dns ?? null;
  }
  async function sign(
    data: unknown,
    requestDigest = hashJson(data),
  ): Promise<string> {
    const result = await wallet().signTypedData({
      expectedController: view()!.selection!.controller,
      requestDigest: requestDigest as `0x${string}`,
      data: data as TypedDataDefinition,
    });
    if (result.status === "cancelled")
      throw Error("Signing cancelled. Your original request is retained.");
    if (result.status === "error")
      throw Error(
        result.code === "web2_wallet_unavailable"
          ? "MOSS is unavailable in the configured HTTPS signing window. Reopen it and retry the retained request."
          : result.code,
      );
    return result.signature;
  }

  // Progress rail completion is read off the authoritative snapshot only. The
  // current marker follows navigation; a step never completes because the
  // browser merely visited or left a screen.
  const railLabels = [
    "Community name",
    "Addresses and names",
    "Media storage",
    "Controller wallet",
  ] as const;
  const railDone = () => [
    Boolean(view()?.dns?.selection?.name || view()?.selection?.name),
    dnsVerified(),
    storageSaved(),
    continuation(),
  ];
  const railCurrent = () => {
    const s = activeScreen();
    if (continuation()) return 3;
    return s === "name" ? 0 : s === "storage" ? 2 : s === "wallet" ? 3 : 1;
  };

  return (
    <section class="web2-theme" aria-label="Web2 community setup">
      <header class="web2-brand">
        <div class="web2-brand-inner">
          <img src={brandMarkUrl} alt="" width="32" height="32" class="web2-brand-mark" />
          <span class="web2-brand-name">Pirate</span>
          <span class="web2-brand-divider" aria-hidden="true" />
          <span class="web2-brand-context">Community setup</span>
        </div>
      </header>
      <Show
        when={
          waitingForInstallation() ||
          waitingForPublishing() ||
          Boolean(view()?.busy && view()?.publishing?.pending)
        }
      >
        <div class="w2-banner-bar">
          <Show when={waitingForInstallation()}>
            <p class="w2-status" role="status">
              Waiting for the Linux installation step to finish. If the connection
              is interrupted, reload this runner and reconcile the saved request.
            </p>
          </Show>
          <Show
            when={
              waitingForPublishing() ||
              Boolean(view()?.busy && view()?.publishing?.pending)
            }
          >
            <p class="w2-status" role="status">
              Activating publishing and verifying capabilities. Reloading will keep
              observing without another restart.
            </p>
          </Show>
        </div>
      </Show>
      <Show
        when={snapshot()}
        fallback={
          <div class="setup-layout">
            <main class="setup-content">
              {sectionError("top")}
              <p role="status">Connecting to the paired setup runner…</p>
            </main>
          </div>
        }
      >
        <div class="setup-layout">
          <main class="setup-content">
          {sectionError("top")}
          <Switch>
            <Match when={!continuation() && activeScreen() === "name"}>
              <h1 tabindex="-1">Name your community</h1>
              <p>Choose the name members will see when they join.</p>
              <form
                id="name-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitName();
                }}
              >
                <label for="community-name">Community name</label>
                <input
                  id="community-name"
                  type="text"
                  autocomplete="off"
                  placeholder="Harbor Lights"
                  value={nameDraft()}
                  aria-invalid={nameError() ? "true" : "false"}
                  onInput={(e) => {
                    setNameDraft(e.currentTarget.value);
                    setNameError("");
                  }}
                />
                <Show when={nameError()}>
                  <p role="alert">{nameError()}</p>
                </Show>
              </form>
              <details>
                <summary>How do I reach the wizard on my VPS?</summary>
                <p>
                  Someone with SSH access starts the helper on the VPS and
                  forwards its port to your computer. Open the local setup
                  address and enter the one-time code from the server terminal
                  within five minutes.
                </p>
                <p>You choose the public address for members in the next step.</p>
              </details>
            </Match>
            <Match when={!continuation() && activeScreen() === "hub"}>
              <h1 tabindex="-1">Addresses and names</h1>
              <p>
                Set the web address members use to open {communityName() || "your community"}.
                You can add member names and a release mirror later.
              </p>
              <div class="hub-card">
                <div class="hub-row" data-testid="hub-web-address">
                  <span class="row-icon" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/></svg></span>
                  <div class="hub-row-text">
                    <h2>Community web address</h2>
                    <p>
                      {view()?.dns?.selection?.hostname ||
                        "Open the community and sign in from any browser."}
                    </p>
                    <p class={"hub-status" + (dnsVerified() ? " hub-verified" : "")}>
                      {dnsVerified()
                        ? "Domain control verified · HTTPS checked after installation"
                        : view()?.dns?.control === "mismatch"
                          ? "Required · Check the TXT value"
                          : view()?.dns?.selection
                            ? "Required · DNS check pending"
                            : "Required"}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={locked()}
                    onClick={() => go("address")}
                  >
                    {dnsVerified() ? "View" : view()?.dns?.selection ? "Continue" : "Set up"}
                  </button>
                </div>
                <div class="hub-row" data-testid="hub-hns">
                  <span class="row-icon" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 14a4.5 4.5 0 0 0 6.4.4l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.7 1.7"/><path d="M14 10a4.5 4.5 0 0 0-6.4-.4l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.7-1.7"/></svg></span>
                  <div class="hub-row-text">
                    <h2>Handshake TLD</h2>
                    <p>Offer member names such as nightshift.harbor.</p>
                    <p class="hub-status">Optional · Unavailable in this pilot</p>
                  </div>
                  <button type="button" onClick={() => go("hns")}>Details</button>
                </div>
                <div class="hub-row" data-testid="hub-ens">
                  <span class="row-icon" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 2.5 5.5 12.2 12 16.5l6.5-4.3z"/><path d="M5.5 13.6 12 21.5l6.5-7.9L12 18z"/></svg></span>
                  <div class="hub-row-text">
                    <h2>ENS name (.eth)</h2>
                    <p>Point an ENS name to a read-only copy of a release.</p>
                    <p class="hub-status">Optional · Unavailable in this pilot</p>
                  </div>
                  <button type="button" onClick={() => go("ens")}>Details</button>
                </div>
              </div>
              <p class="setup-note">
                {dnsVerified()
                  ? "You can continue with both optional names skipped."
                  : "Verify control of the web address to continue."}
              </p>
            </Match>
            <Match when={!continuation() && activeScreen() === "address"}>
              <h1 tabindex="-1">Set your web address</h1>
              {sectionError("dns")}
              <Web2DnsSection
                view={() => view()}
                locked={locked}
                act={(action, input) => dnsAct(action, input)}
                draftName={() => nameDraft()}
              />
            </Match>
            <Match when={!continuation() && activeScreen() === "hns"}>
              <h1 tabindex="-1">Handshake member names</h1>
              <p>
                Connect a Handshake top-level domain you control to offer
                eligible members names beneath it.
              </p>
              <p>
                Handshake setup is unavailable in this pilot. You can revisit
                it in Community Management when enabled.
              </p>
            </Match>
            <Match when={!continuation() && activeScreen() === "ens"}>
              <h1 tabindex="-1">ENS release mirror</h1>
              <p>
                Use an ENS name you control to point readers to a published,
                read-only copy of your community.
              </p>
              <p>Members sign in at the community web address.</p>
              <p>
                ENS release mirroring is unavailable in this pilot. You can
                revisit it in Community Management when enabled.
              </p>
            </Match>
            <Match when={!continuation() && activeScreen() === "storage"}>
              <h1 tabindex="-1">Media storage</h1>
              {sectionError("storage")}
              <Web2StorageSection
                view={() => view()}
                locked={locked}
                act={(action, input) => storageAct(action, input)}
              />
              <Web2SpeechSection
                view={() => view()}
                locked={locked}
                act={(action, input) => speechAct(action, input)}
              />
            </Match>
            <Match when={!continuation() && activeScreen() === "wallet"}>
              <h1 tabindex="-1">Connect your controller wallet</h1>
              <p>
                This wallet will authorize registration and control your
                community settings.
              </p>
              <p>
                Network: {view()!.policy.chainId}. Hosted enrollment:{" "}
                {view()!.policy.serviceOrigin}.
              </p>
              <div class="hub-card">
                <div class="hub-row">
                  <div class="hub-row-text">
                    <h2>{view()?.dns?.selection?.name || communityName()}</h2>
                    <p>{view()?.dns?.selection?.hostname}</p>
                    <p class="hub-status hub-verified">
                      Domain control verified. Handshake and ENS skipped.
                    </p>
                  </div>
                </div>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(async () => {
                    const state = await send("prepare", {
                      controller: controller(),
                      publisher: view()!.serverPublisher?.address ?? "",
                      noticeAccepted: accepted(),
                    });
                    return state;
                  });
                }}
              >
                <p data-testid="enrollment-identity">
                  Community: {view()!.dns?.selection?.name ?? ""} at{" "}
                  {view()!.dns?.verifiedHostname ?? ""}
                </p>
                <button
                  type="button"
                  disabled={locked()}
                  onClick={() =>
                    void perform(async () => {
                      const account = await wallet().connect();
                      setController(account.address);
                      if (!owner()) setOwner(account.address);
                      setRolesReviewed(false);
                      return api.state();
                    })
                  }
                >
                  Connect MOSS
                </button>
                <p>Controller: {controller() || "Connect your human controller"}</p>
                <p>
                  Server publisher:{" "}
                  {view()!.serverPublisher?.address ??
                    "Managed publisher custody unavailable"}
                </p>
                <label>
                  Owner wallet
                  <input
                    required
                    pattern="0x[a-fA-F0-9]{40}"
                    value={owner()}
                    onInput={(e) => {
                      setOwner(e.currentTarget.value.toLowerCase());
                      setRolesReviewed(false);
                      setOwnerReviewed(false);
                    }}
                    disabled={locked()}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={rolesReviewed()}
                    onChange={(e) => setRolesReviewed(e.currentTarget.checked)}
                    disabled={locked()}
                  />
                  I reviewed the controller, owner and server publisher
                </label>
                <p>{view()!.notice}</p>
                <label>
                  <input
                    type="checkbox"
                    checked={accepted()}
                    onChange={(e) => setAccepted(e.currentTarget.checked)}
                    disabled={locked()}
                  />
                  I accept this pilot notice and its storage limitations.
                </label>
                <button
                  type="submit"
                  disabled={
                    locked() ||
                    !accepted() ||
                    !rolesReviewed() ||
                    !controller() ||
                    !view()!.serverPublisher
                  }
                >
                  Prepare enrollment
                </button>
              </form>
            </Match>
            <Match when={continuation() && storageDetour()}>
              <h1 tabindex="-1">Media storage</h1>
              {sectionError("storage")}
              <p data-testid="storage-detour-identity">
                Community: {view()!.selection!.name} at {view()!.selection!.origin}
              </p>
              <Web2StorageSection
                view={() => view()}
                locked={locked}
                act={(action, input) => storageAct(action, input)}
              />
              <Web2SpeechSection
                view={() => view()}
                locked={locked}
                act={(action, input) => speechAct(action, input)}
              />
            </Match>
            <Match when={continuation()}>
              <h1 tabindex="-1">Set up your HTTPS community</h1>
              <h2>{view()!.selection!.name}</h2>
              <p>{view()!.selection!.origin}</p>
              <p>Controller: {view()!.selection!.controller}</p>
              <p>Publisher: {view()!.selection!.publisher}</p>
              <p>Community: {view()!.selection!.communityId}</p>
              <p role="status">Setup state: {view()!.phase}</p>
              <Show when={view()!.selection && !view()!.challenge}>
                {sectionError("enrollment")}
                <div class="w2-actions">
                  <button
                    disabled={locked()}
                    onClick={() =>
                      void perform(() => send("resume-prepare"), false, "enrollment")
                    }
                  >
                    Resume original preparation
                  </button>
                </div>
              </Show>
              <Show when={view()!.challenge}>
                <p>{view()!.notice}</p>
                <p>
                  Policy: {view()!.policy.admissionPolicy.version} (
                  {view()!.policy.admissionPolicy.sha256}). Initial controller gas:{" "}
                  {formatEther(BigInt(view()!.policy.controllerInitialWei))} ETH.
                  Initial publisher gas:{" "}
                  {formatEther(BigInt(view()!.policy.publisherInitialWei))} ETH.
                </p>
                <p>
                  Your wallet authorizes this community, its controller and publisher,
                  exact origin, configuration and selected pilot policy. It does not
                  send a community transaction.
                </p>
                {sectionError("enrollment")}
                <Show when={!view()!.controllerAuthorized}>
                  <div class="w2-actions">
                    <button
                      class="primary"
                      disabled={locked()}
                      onClick={() =>
                        void perform(
                          async () =>
                            send("authorize", {
                              signature: await sign(view()!.challenge),
                            }),
                          false,
                          "enrollment",
                        )
                      }
                    >
                      Authorize the exact community installation
                    </button>
                  </div>
                </Show>
                <Show when={view()!.controllerAuthorized && !registrationSectionVisible()}>
                  <div class="w2-actions">
                    <button
                      disabled={locked()}
                      onClick={() =>
                        void perform(() => send("reconcile"), false, "enrollment")
                      }
                    >
                      Reconcile original enrollment
                    </button>
                  </div>
                </Show>
              </Show>
              <Show when={view()!.controllerAuthorized}>
                <section class="w2-section">
                  <h2>Install on this Linux host</h2>
                  <Show
                    when={view()!.installationAvailable}
                    fallback={
                      <>
                        {sectionError("install")}
                        <p>
                          The real Linux Web2 installer is unavailable. Enrollment is
                          retained; this community is not reported installed.
                        </p>
                      </>
                    }
                  >
                    <Show when={!view()!.installPlan && !installRunning()}>
                      {sectionError("install")}
                      <div class="w2-actions">
                        <button
                          class="primary"
                          disabled={locked()}
                          onClick={() =>
                            void perform(
                              () => send("installation-prepare"),
                              false,
                              "install",
                            )
                          }
                        >
                          Review Linux installation
                        </button>
                      </div>
                    </Show>
                    <Show when={view()!.installationReselectionAvailable}>
                      <p>
                        After the previous installation has been archived and stopped,
                        you can review a new installation on this host using the
                        existing registration.
                      </p>
                      <div class="w2-actions">
                        <button
                          disabled={locked()}
                          onClick={() =>
                            void perform(
                              async () => {
                                const { planId, planDigest } = view()!.installPlan!;
                                return send("installation-reselect", {
                                  planId,
                                  planDigest,
                                });
                              },
                              false,
                              "install",
                            )
                          }
                        >
                          Select a new installation for this registration
                        </button>
                      </div>
                    </Show>
                    <Show when={view()!.installPlan && !installRunning()}>
                      <p>
                        Install {view()!.installPlan!.summary.name} at{" "}
                        {view()!.installPlan!.summary.origin}, using the authorized
                        controller and publisher shown above.
                      </p>
                      <label>
                        <input
                          type="checkbox"
                          checked={
                            reviewedPlanDigest() === view()!.installPlan!.planDigest
                          }
                          onChange={(e) =>
                            setReviewedPlanDigest(
                              e.currentTarget.checked
                                ? view()!.installPlan!.planDigest
                                : null,
                            )
                          }
                          disabled={locked()}
                        />
                        I reviewed this installation on the selected host.
                      </label>
                      {sectionError("install")}
                      <div class="w2-actions">
                        <button
                          class="primary"
                          disabled={
                            locked() ||
                            reviewedPlanDigest() !== view()!.installPlan!.planDigest
                          }
                          onClick={() =>
                            void perform(
                              async () => {
                                const current = view()!;
                                const installationSignature =
                                  current.installationApproved
                                    ? undefined
                                    : await sign(current.installationChallenge);
                                return send("install", {
                                  planId: current.installPlan!.planId,
                                  planDigest: current.installPlan!.planDigest,
                                  approved: true,
                                  ...(installationSignature === undefined
                                    ? {}
                                    : { installationSignature }),
                                });
                              },
                              false,
                              "install",
                            )
                          }
                        >
                          Install reviewed community
                        </button>
                        <button
                          disabled={locked()}
                          onClick={() =>
                            void perform(
                              () => send("installation-status"),
                              false,
                              "install",
                            )
                          }
                        >
                          Read installation status
                        </button>
                      </div>
                    </Show>
                    <Show when={installRunning()}>
                      <p class="hub-status hub-verified">
                        Installation running on this host.
                      </p>
                      {sectionError("install")}
                      <div class="w2-actions">
                        <button
                          disabled={locked()}
                          onClick={() =>
                            void perform(
                              () => send("installation-status"),
                              false,
                              "install",
                            )
                          }
                        >
                          Read installation status
                        </button>
                      </div>
                    </Show>
                  </Show>
                </section>
              </Show>
              <Show when={registrationSectionVisible()}>
                <section class="w2-section">
                  <h2>Community registration</h2>
                  <p>
                    Registration starts automatically after the registrar verifies a
                    fresh signed public HTTPS readback of this exact installation. Only
                    that verified original is registered; a lost reply is reconciled
                    rather than replaced.
                  </p>
                  {sectionError("registration")}
                  <div class="w2-actions">
                    <button
                      class="primary"
                      disabled={locked()}
                      onClick={() =>
                        void perform(() => send("reconcile"), false, "registration")
                      }
                    >
                      Reconcile original enrollment
                    </button>
                  </div>
                </section>
              </Show>
              <Show when={registrationConsumed()}>
                <Show when={view()!.fundingAvailable}>
                  <section class="w2-section">
                    <h2>Initial publication gas</h2>
                    <p>
                      Pirate supplies the policy's capped initial gas allocation. Each
                      distinct recipient authorizes this enrollment; no funding key is
                      collected.
                    </p>
                    <For each={view()!.recipients}>
                      {(r) => (
                        <p>
                          {r.address}: {formatEther(BigInt(r.value))} ETH
                        </p>
                      )}
                    </For>
                    {sectionError("funding")}
                    <div class="w2-actions">
                      <button
                        class="primary"
                        disabled={locked()}
                        onClick={() =>
                          void perform(() => send("topup"), false, "funding")
                        }
                      >
                        {view()!.fundingAuthorized
                          ? "Retry original gas allocation"
                          : "Authorize initial gas allocation"}
                      </button>
                    </div>
                  </section>
                </Show>
                <section class="w2-section">
                  <h2>Owner publishing authorization</h2>
                  <p>
                    Publishing is reviewed separately from enrollment, login and song
                    terms. Policy: {view()!.policy.admissionPolicy.version} (
                    {view()!.policy.admissionPolicy.sha256}).
                  </p>
                  <Show when={!view()!.publishing}>
                    <label>
                      Nominated owner wallet
                      <input
                        pattern="0x[a-fA-F0-9]{40}"
                        value={owner() || view()!.selection!.controller}
                        onInput={(e) => {
                          setOwner(e.currentTarget.value.toLowerCase());
                          setRolesReviewed(false);
                        }}
                        disabled={locked()}
                      />
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={rolesReviewed()}
                        onChange={(e) => setRolesReviewed(e.currentTarget.checked)}
                        disabled={locked()}
                      />
                      I reviewed the controller, owner and server publisher for
                      publishing
                    </label>
                    {sectionError("publishing")}
                    <div class="w2-actions">
                      <button
                        class="primary"
                        disabled={locked() || !rolesReviewed()}
                        onClick={() =>
                          void perform(
                            () =>
                              send("publishing-prepare", {
                                ownerWallet: owner() || view()!.selection!.controller,
                                rolesReviewed: rolesReviewed(),
                              }),
                            false,
                            "publishing",
                          )
                        }
                      >
                        Review owner publishing
                      </button>
                    </div>
                  </Show>
                  <Show when={view()!.publishing}>
                    <p>Owner: {view()!.publishing!.authorization.ownerWallet}</p>
                    <p>
                      Window: {view()!.publishing!.authorization.validFrom} through{" "}
                      {view()!.publishing!.authorization.expiresAt} (Unix seconds).
                    </p>
                    <p>
                      Destination: chain{" "}
                      {view()!.publishing!.selection.grant.destination.chainId}, Posts{" "}
                      {view()!.publishing!.selection.grant.destination.postsContract},
                      publisher{" "}
                      {view()!.publishing!.selection.grant.destination.publisher}.
                    </p>
                    <p>
                      Limits: songs {view()!.publishing!.selection.grant.limits.songs};
                      pin additions {view()!.publishing!.selection.grant.limits.pinAdds}
                      ; pin bytes {view()!.publishing!.selection.grant.limits.pinBytes};
                      recognition requests{" "}
                      {view()!.publishing!.selection.grant.limits.recognitionRequests};
                      post fee wei{" "}
                      {view()!.publishing!.selection.grant.limits.postFeeWei}.
                    </p>
                    {sectionError("publishing")}
                    <Show when={!view()!.publishing!.authorized}>
                      <label>
                        <input
                          type="checkbox"
                          checked={ownerReviewed()}
                          onChange={(e) => setOwnerReviewed(e.currentTarget.checked)}
                          disabled={locked()}
                        />
                        I reviewed the owner policy, window, destination and every
                        service limit
                      </label>
                      <div class="w2-actions">
                        <button
                          class="primary"
                          disabled={locked() || !ownerReviewed()}
                          onClick={() =>
                            void perform(
                              async () =>
                                send("publishing-authorize", {
                                  signature: await sign(
                                    view()!.publishing!.typedData,
                                    view()!.publishing!.requestDigest,
                                  ),
                                  requestDigest: view()!.publishing!.requestDigest,
                                  reviewed: ownerReviewed(),
                                }),
                              false,
                              "publishing",
                            )
                          }
                        >
                          Authorize owner publishing
                        </button>
                      </div>
                    </Show>
                    <Show
                      when={
                        view()!.publishing!.authorized && !view()!.publishing!.attached
                      }
                    >
                      <Show when={view()!.publishing!.activationPending}>
                        <p>
                          Publishing grant attached and retained. Service
                          activation is still pending.
                        </p>
                      </Show>
                      <div class="w2-actions">
                        <button
                          class="primary"
                          disabled={
                            locked() ||
                            (!view()!.publishing!.pending && !view()!.publishing!.live)
                          }
                          onClick={() =>
                            void perform(
                              () =>
                                send(
                                  view()!.publishing!.pending
                                    ? "publishing-reconcile"
                                    : "publishing-attach",
                                ),
                              false,
                              "publishing",
                            )
                          }
                        >
                          {view()!.publishing!.pending
                            ? "Reconcile original publishing attachment"
                            : "Attach reviewed publishing grant"}
                        </button>
                      </div>
                    </Show>
                    <Show when={view()!.publishing!.attached}>
                      <p class="hub-status hub-verified">
                        {view()!.publishing!.live
                          ? "Publishing grant attached"
                          : "Original grant attachment recorded; window expired"}
                      </p>
                    </Show>
                  </Show>
                </section>
              </Show>
              <section class="w2-section">
                <h2>Media storage</h2>
                <p>
                  Check, rotate or recover the community media credential for this
                  installation. Returning continues this same enrollment.
                </p>
                <div class="w2-actions">
                  <button
                    type="button"
                    disabled={locked()}
                    onClick={() => {
                      setError("");
                      setStorageDetour(true);
                    }}
                  >
                    Open media storage
                  </button>
                </div>
                <Show when={view()!.observation}>
                  <p role="status">
                    Last installation observation: {view()!.observation!.state}
                  </p>
                </Show>
              </section>
            </Match>
          </Switch>
          </main>
          <aside class="setup-rail" aria-label="Setup progress">
            <h2>Setup progress</h2>
            <ol>
              <For each={railLabels}>
                {(label, index) => (
                  <li aria-current={index() === railCurrent() ? "step" : undefined}>
                    <span
                      aria-hidden="true"
                      class={
                        "rail-marker" +
                        (railDone()[index()] || index() <= railCurrent()
                          ? " rail-active"
                          : "")
                      }
                    >
                      {index() < railCurrent() || railDone()[index()] ? "✓" : index() + 1}
                    </span>
                    <span class={index() === railCurrent() ? "rail-current" : "rail-label"}>
                      {label}
                    </span>
                  </li>
                )}
              </For>
            </ol>
          </aside>
        </div>
        <footer class="setup-footer">
          <Show when={error() || waitingForInstallation() || Boolean(view()?.selection || view()?.dns?.selection || view()?.busy || (view()?.mediaStorage && view()!.mediaStorage!.state !== "empty"))}>
            <button
              type="button"
              class="footer-refresh"
              disabled={busy()}
              onClick={() => void perform(() => api.state(), true)}
            >
              Refresh retained setup
            </button>
          </Show>
          <Show when={!continuation() && activeScreen() === "hub"}>
            <button type="button" class="footer-back" onClick={() => { setNameDraft(communityName()); go("name"); }}>
              <span aria-hidden="true" class="nav-arrow-back">←</span>Edit name
            </button>
            <button
              type="button"
              class="footer-primary"
              disabled={!dnsVerified() || locked()}
              onClick={() => go("storage")}
            >
              Continue setup<span aria-hidden="true" class="nav-arrow">→</span>
            </button>
          </Show>
          <Show when={!continuation() && activeScreen() === "name"}>
            <button type="submit" form="name-form" class="footer-primary">
              Continue<span aria-hidden="true" class="nav-arrow">→</span>
            </button>
          </Show>
          <Show when={!continuation() && (activeScreen() === "address" || activeScreen() === "hns" || activeScreen() === "ens")}>
            <button type="button" class="footer-back" onClick={() => go("hub")}>
              <span aria-hidden="true" class="nav-arrow-back">←</span>Back to addresses
            </button>
          </Show>
          <Show when={continuation() && storageDetour()}>
            <button
              type="button"
              class="footer-back"
              onClick={() => {
                setError("");
                setStorageDetour(false);
              }}
            >
              <span aria-hidden="true" class="nav-arrow-back">←</span>Back to setup
            </button>
          </Show>
          <Show when={!continuation() && activeScreen() === "storage"}>
            <button type="button" class="footer-back" onClick={() => go("hub")}>
              <span aria-hidden="true" class="nav-arrow-back">←</span>Back to addresses
            </button>
            <button
              type="button"
              class="footer-primary"
              disabled={!storageSaved() || locked()}
              onClick={() => go("wallet")}
            >
              Continue setup<span aria-hidden="true" class="nav-arrow">→</span>
            </button>
          </Show>
          <Show when={!continuation() && activeScreen() === "wallet"}>
            <button type="button" class="footer-back" onClick={() => go("storage")}>
              <span aria-hidden="true" class="nav-arrow-back">←</span>Back to media storage
            </button>
          </Show>
        </footer>

      </Show>
    </section>
  );
}
