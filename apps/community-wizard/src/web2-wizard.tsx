import { createEffect, createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import type { Address, Hex, TypedDataDefinition } from "viem";
import { hashJson } from "../../../packages/community/common.ts";
import { checkUntilAnswered, type Checking } from "../../../packages/page/check-until-answered.ts";
import type { Web2ActivationBatchData, Web2Wallet } from "../../../deploy/linux/web2-operator-inputs.ts";
import type { OwnerBudgetGrant } from "../../../packages/release/owner-grant.ts";
import {
  AddCommunityAddressPage,
  CommunityDomainsPage,
  addressCorrection,
  entrance,
  type CommunityAddress,
  type NameKind,
} from "./setup/community-address.tsx";
import { PrimaryOpeningPage, PrimaryRecheckPage } from "./setup/primary-recheck.tsx";
import { Spinner } from "./design-system.ts";
import { createWeb2SigningWindow } from "./web2-signing-window.ts";
import {
  advancePublishingClockAnchor,
  createPublishingClockAnchor,
  activationTerms,
  publishingClockNow,
  publishingOffer,
  publishingReview,
  publishingTerms,
  publishingWindow,
  requireCurrentPublishing,
  requireSameSetup,
  requireShownTerms,
  type PublishingClockAnchor,
} from "./web2-publishing-review.ts";
import { createWeb2WizardClient, type Web2Action, type Web2Snapshot, type Web2WizardView } from "./web2-api.ts";
import { clearPendingRequest, pendingRequest, retainPendingRequest } from "./web2-storage.tsx";
import { createSpeechKey } from "./web2-speech.tsx";
import type { Web2SpeechOutcome } from "../server/web2-speech-setup.ts";
import {
  clearPendingTelegramRequest,
  confirmedTelegramRequest,
  leftTelegramRequest,
  pendingTelegramRequest,
  retainConfirmedTelegramRequest,
  retainLeftTelegramRequest,
  retainPendingTelegramRequest,
} from "./web2-telegram.tsx";
import type { Web2StorageOutcome } from "../server/web2-storage-setup.ts";
import type { Web2TelegramOutcome } from "../server/web2-telegram-setup.ts";
import type { EnsCheckOutcome, Web2EnsMirrorOutcome } from "../server/web2-ens-mirror.ts";
import { ENS_BLOCKED, ensMirrorIsConnected, ensPageState, ensRefusal, type EnsBlocked } from "./setup/ens-mirror-model.ts";
import { EnsPage, type EnsPublishState } from "./setup/ens-pages.tsx";
import {
  AddDomainPage,
  AddressesPage,
  ApprovalPage,
  ConnectDomainPage,
  ConnectWalletPage,
  StorageLeftPage,
  StoragePage,
  type DnsRecordStatus,
  type DnsRecordView,
  type DomainStatus,
} from "./setup/setup-pages.tsx";
import { DifferentWalletPage, RegisterApprovalPage } from "./setup/wallet-pages.tsx";
import { CommunityNameStep } from "./web2-identity.tsx";
import { SpeechPage } from "./setup/speech-pages.tsx";
import { saveRefusal, type SaveRefusal } from "./setup/save-refusal.ts";
import { askedActivationUntil, keepAskedActivation, keepSentActivation, sentActivation, type SentActivation } from "./setup/sent-activation.ts";
import { isArabic, SetupHeading, SetupNav, SetupShell, type SetupStep } from "./setup/setup-shell.tsx";
import {
  ACTIVATION_OBSERVE_MS,
  ACTIVATION_SAFE_BLOCK_BUDGET_MS,
  POSTING_WALLET_POLL_MS,
  OPERATOR_STEP_POLL_MS,
  PUBLISHING_DELIVERY_POLL_MS,
  PUBLISHING_GAP_POLL_MS,
  classifyObserveFailure,
  classifyRevertedOperations,
  isActivationPendingError,
  isRecoverableSavedInstallView,
  isStaleSafeObserveError,
  isTemporaryReadFailure,
  isWeb2SessionEnded,
  isWeb2TransportError,
  shouldPollWeb2State,
  stoppedFailureFromError,
  stopsBeforeWallet,
  type StoppedFailureBase,
} from "./setup/setup-failure.ts";
import { type WaitKind, fundingConfirmationPending, waitProgress } from "./setup/setup-progress.ts";
import { SessionFrame } from "./setup/session-badge.tsx";
import {
  createSessionAnchor,
  remainingSessionSeconds,
  shouldExpireSessionLocally,
  type SessionCountdownAnchor,
} from "./setup/session-status.ts";
import { ownerNeeds, type OwnerNeed } from "./setup/owner-needs.ts";
import { SettingsGroup, SettingsPage, SettingsRow } from "./setup/settings-page.tsx";
import { backupCopyValue, ensValue, handshakeValue, roomValue, speechValue, storageValue, telegramValue, walletValue } from "./setup/settings-values.ts";
import { PublishingWaitPage, StatusPage, WaitPage, type FundingHelp } from "./setup/setup-states.tsx";
import { ConnectHandshakePage, HandshakePage, type HandshakeConnectRecord } from "./setup/handshake-pages.tsx";
import { afterStorage, openingScreen, setupSteps } from "./setup/setup-order.ts";
import { BackupCopyPage } from "./setup/backup-copy-page.tsx";
import { PostingWalletPage } from "./setup/posting-wallet-page.tsx";
import { PostRoomPage } from "./setup/post-room-page.tsx";
import { StorageStatusPage } from "./setup/storage-status-page.tsx";
import {
  ConnectTelegramPage,
  TelegramBotPage,
} from "./setup/telegram-pages.tsx";
import {
  confirmsTelegramSave,
  offersTelegramStep,
  opensTelegramFirst,
  telegramSaveError,
  telegramShownError,
  type TelegramError,
  type TelegramRefusal,
} from "./setup/telegram-step.ts";
import "./setup/setup.css";

/** Installed Community setup. The pages are the kit-built components shown in
 * Storybook (src/setup); this file only decides which page the authoritative
 * server snapshot calls for and sends the same actions as before. Before
 * enrollment the operator navigates name, storage, addresses, speech and wallet.
 * After it, each page follows from the snapshot: an approval when a signature
 * is due, a wait while the server works, and steps that need no decision run
 * once on their own. A failed step stops on "Setup stopped" with Try again,
 * which re-derives the page from a fresh snapshot. */

type Screen = "name" | "addresses" | "add-domain" | NameKind | "records" | "handshake-records" | "storage" | "speech" | "wallet";
type ApprovalError = "failed" | "not-finished" | "popup-blocked" | "signing-unavailable" | "wrong-wallet" | "expired";
/** A connected account that the services file does not name. */
const DIFFERENT_WALLET = "web2_controller_not_selected";
const STORAGE_STOPPED_CODES = new Set([
  "pin_provider_unavailable",
  "community_storage_access_unconfirmed",
  "ipfs_unavailable",
  "pin_not_retained",
  "public_ipfs_unavailable",
  "web2_configuration_pin_uncertain",
  "media_storage_credential_missing",
  "media_storage_bucket_gone",
  "pin_credentials_missing",
]);
/** Steps that settle an effect already sent and need no speech key first. */
const SETTLING_STEPS = new Set([
  "register-host", "install-observe", "install-check", "register-status", "register-send",
  "register-confirm", "funding-settlement", "topup-confirm", "publishing-reconcile", "activation-reconcile",
]);
const installRecovery = { action: "install" } as const;
type Recovery =
  | typeof installRecovery
  | { action: "storage-reconcile"; requestId: string }
  | { action: "storage-save"; retry: () => void };
type ApprovalStep = "register" | "install" | "publish" | "activate";
type Failure =
  | (StoppedFailureBase & {
      recovery?: Recovery;
      /** The explicit step Try again runs, where re-reading state is not enough. */
      retry?: () => Promise<Web2Snapshot>;
      /** Failure came from saving, reconciling, or checking storage: Change storage key stays available even on a timeout. */
      storageAction?: boolean;
    })
  /** Shown on the page of this approval, and nowhere else. */
  | { kind: "approval"; error: ApprovalError; step?: ApprovalStep }
  | { kind: "connection-lost" }
  | { kind: "session-ended" };

class WalletError extends Error {
  constructor(readonly kind: Exclude<ApprovalError, "expired" | "failed">, message: string) {
    super(message);
  }
}
const signatureFrom = (result: Awaited<ReturnType<Web2Wallet["signTypedData"]>>): string => {
  if (result.status === "cancelled") throw new WalletError("not-finished", "Signing cancelled.");
  if (result.status === "error") throw walletError(result.code);
  return result.signature;
};

const walletError = (code: string) =>
  new WalletError(
    code === "web2_wallet_signing_unavailable"
      ? "signing-unavailable"
      : /popup_blocked|unavailable/.test(code)
        ? "popup-blocked"
        : /account|controller/.test(code)
          ? "wrong-wallet"
          : "not-finished",
    code,
  );

export function Web2Wizard(props: { opening: Web2Snapshot; editDomain?: boolean }) {
  const api = createWeb2WizardClient();
  const [snapshot, setRawSnapshot] = createSignal<Web2Snapshot>();
  const [sessionAnchor, setSessionAnchor] = createSignal<SessionCountdownAnchor | null>(null);
  const [sessionRemaining, setSessionRemaining] = createSignal<number | undefined>(undefined);
  const [publishingAnchor, setPublishingAnchor] = createSignal<PublishingClockAnchor | null>(null);
  const [recoveringSpeechSave, setRecoveringSpeechSave] = createSignal(false);
  const [returnedSite, setReturnedSite] = createSignal(false);
  const setSnapshot = (next: Web2Snapshot) => {
    // The recovery read may find the runner still working. Keep the warning
    // through busy snapshots until the state poll sees an idle runner.
    if (!next.view.busy) setRecoveringSpeechSave(false);
    if (next.view.returned || (next.view.publishing?.grantAttached && !next.view.publishing.attached && !next.view.observation))
      setReturnedSite(true);
    if (next.sessionRemainingSeconds !== undefined) {
      const anchor = createSessionAnchor(next.sessionRemainingSeconds);
      setSessionAnchor(anchor);
      setSessionRemaining(anchor.remainingSeconds);
    }
    if (next.serverTimeSeconds !== undefined) {
      const serverTime = next.serverTimeSeconds;
      setPublishingAnchor((prev) =>
        prev ? advancePublishingClockAnchor(prev, serverTime) : createPublishingClockAnchor(serverTime),
      );
    }
    const pub = next.view.publishing;
    if (!pub || pub.live) setExpiredGrant(undefined);
    // The server follows a transaction now. A kept one is never sent again.
    if (sent() && (next.view.activation?.transactionHash || next.view.activation?.live)) keepSent(null);
    setRawSnapshot(next);
  };
  const [busy, setBusy] = createSignal(false);
  const [checkingStorage, setCheckingStorage] = createSignal(false);
  const [storageCheckError, setStorageCheckError] = createSignal<{ message: string; code?: string }>();
  const [heldFailure, setFailure] = createSignal<Failure | null>(null);
  /** Another tab can move setup on while an approval fails here. The page that
   * then waits must go on by itself, so that failure does not count there. */
  const failure = (): Failure | null => {
    const held = heldFailure();
    if (held?.kind !== "approval" || !held.step) return held;
    const page = shownPage();
    return !page || (page.page === "approve" && page.kind === held.step) ? held : null;
  };
  const [screen, setScreen] = createSignal<Screen | null>(props.editDomain ? "addresses" : null);
  const [storageDetour, setStorageDetour] = createSignal(false);
  const [speechDetour, setSpeechDetour] = createSignal(false);
  const [domainDraft, setDomainDraft] = createSignal("");
  const [domainError, setDomainError] = createSignal<"invalid" | "other-server">();
  const [dnsCheckFailed, setDnsCheckFailed] = createSignal(false);
  const [handshakeCheckFailed, setHandshakeCheckFailed] = createSignal(false);
  const [token, setToken] = createSignal("");
  const [addressDraft, setAddressDraft] = createSignal<CommunityAddress>();
  const [addressError, setAddressError] = createSignal<string>();
  const [storageError, setStorageError] = createSignal<"empty" | "not-saved" | "rejected" | "plan-full" | "bucket-refused" | "other-bucket" | "unreachable" | "unreadable" | "changed">();
  /** Files left in a storage that was given up, until the owner has read it. */
  const [storageLeft, setStorageLeft] = createSignal<readonly string[]>();
  const [pending, setPending] = createSignal(pendingRequest());
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  /** What waited for the owner when they left Settings. It does not open Settings again. */
  const [needsLeft, setNeedsLeft] = createSignal<readonly OwnerNeed[]>([]);
  /** The page open above Settings, for the rows that have no other state of their own. */
  const [settingsDetail, setSettingsDetail] = createSignal<"storage" | "wallet" | "room" | "backup">();
  const [telegramScreen, setTelegramScreen] = createSignal<"auto" | "live" | "connect" | "bot">("auto");
  const [telegramReplacing, setTelegramReplacing] = createSignal(false);
  const [telegramToken, setTelegramToken] = createSignal("");
  const [telegramError, setTelegramError] = createSignal<TelegramError | TelegramRefusal>();
  const [telegramDisconnectFailed, setTelegramDisconnectFailed] = createSignal<number | null>(null);
  const [telegramChanged, setTelegramChanged] = createSignal(false);
  const [ensMirrorOpen, setEnsMirrorOpen] = createSignal(false);
  const [handshakeOpen, setHandshakeOpen] = createSignal(false);
  const [ensPublish, setEnsPublish] = createSignal<EnsPublishState>();
  const [ensRefused, setEnsRefused] = createSignal<EnsBlocked>();
  /** Check was pressed, or the record was missing when the page opened. */
  const [ensFollowing, setEnsFollowing] = createSignal(false);
  const [ensQuiet, setEnsQuiet] = createSignal(false);
  /** The last real answer. A failed read does not replace it. */
  const [ensSeen, setEnsSeen] = createSignal<Exclude<EnsCheckOutcome, "unavailable">>();
  const [ensCheckFailed, setEnsCheckFailed] = createSignal(false);
  const [telegramCleanupAutoTried, setTelegramCleanupAutoTried] = createSignal(false);
  const [pendingTelegram, setPendingTelegram] = createSignal(pendingTelegramRequest());
  const [confirmedTelegram, setConfirmedTelegram] = createSignal(confirmedTelegramRequest());
  const [leftTelegram, setLeftTelegram] = createSignal(leftTelegramRequest());
  /** Pressed on this page. The setup server remembers it from then on. */
  const [telegramSkipped, setTelegramSkipped] = createSignal(false);
  const [connectError, setConnectError] = createSignal<"not-finished" | "popup-blocked" | "signing-unavailable">();
  /** The connected account, when this server is set up for another one. */
  const [refusedWallet, setRefusedWallet] = createSignal<string>();
  const [signingPreflight, setSigningPreflight] = createSignal<"idle" | "checking" | "ready" | "unavailable" | "missing">("idle");
  const [signingPreflightOrigin, setSigningPreflightOrigin] = createSignal<string | null>(null);
  /** The preflight is repeating until the network has a recent block. */
  const [networkWaiting, setNetworkWaiting] = createSignal(false);
  let signingPreflightAttempt = 0;
  const [installing, setInstalling] = createSignal(false);
  const attempted = new Set<string>();

  const view = () => snapshot()?.view;
  const [expiredGrant, setExpiredGrant] = createSignal<number>();
  const review = createMemo(() => {
    const v = view();
    if (!v || v.publishing?.authorized === true) return;
    const terms = publishingTerms(v);
    if (!terms) return;
    const anchor = publishingAnchor();
    const nowSeconds = anchor ? publishingClockNow(anchor) : Date.now() / 1000;
    if (expiredGrant() === terms.expiresAt) return "expired" as const;
    const closed = publishingWindow(v, nowSeconds);
    if (closed) return closed;
    try {
      return v.publishing ? publishingReview(v, nowSeconds) : publishingOffer(v, nowSeconds);
    } catch {
      // An incomplete or inconsistent original cannot be displayed for consent.
    }
    return "unavailable" as const;
  });
  const shownTerms = () => {
    const shown = review();
    return typeof shown === "object" ? shown : undefined;
  };
  createEffect(
    () => {
      const v = view();
      const end = v && typeof review() === "object" ? publishingTerms(v)?.expiresAt : undefined;
      return end ? { end, anchor: publishingAnchor() } : undefined;
    },
    (active) => {
      if (!active) return;
      const timer = window.setInterval(() => {
        const now = active.anchor ? publishingClockNow(active.anchor) : Date.now() / 1000;
        if (now >= active.end) setExpiredGrant(active.end);
      }, 1000);
      return () => window.clearInterval(timer);
    },
  );
  const dns = () => view()?.dns ?? null;
  const hostname = () => dns()?.selection?.hostname ?? "";
  const communityName = () => view()?.identity?.name || dns()?.selection?.name || view()?.selection?.name || "";
  const dnsVerified = () => dns()?.control === "verified";
  const media = () => view()?.mediaStorage;
  /** The last reply's outcome when it came from a storage action. */
  const storageOutcome = (): Web2StorageOutcome | undefined => {
    const outcome = view()?.outcome;
    return outcome?.action.startsWith("storage-")
      ? (outcome as Web2StorageOutcome)
      : undefined;
  };
  const storageReady = () =>
    media()?.state === "saved" &&
    media()?.observation?.outcome !== "declined" &&
    !media()?.configurationMissing;
  const speech = () => view()?.speechCredential;
  const speechRequired = () => view()?.speechRequired !== false;
  const beforeWallet = (): Screen => (speechRequired() ? "speech" : "addresses");
  const speechBusy = () => busy() || Boolean(view()?.busy);
  const speechKey = createSpeechKey({
    saved: speech,
    busy: speechBusy,
    live: () => isLive(),
    act: speechAct,
    onDone: () => {
      if (continuation()) {
        resetAttempts();
        setFailure(null);
        setSpeechDetour(false);
        // Also after a reload, which opens an unanswered save's page by itself.
        if (isLive() && !storageNeedsReturn()) setSettingsOpen(true);
      } else {
        go("wallet");
      }
    },
    onStay: () => {
      if (continuation()) {
        if (!isLive()) setSpeechDetour(true);
      } else {
        setScreen("speech");
      }
    },
  });
  const telegram = () => view()?.telegram ?? null;
  const ensPage = () => ensPageState(view()?.ensMirror);
  const handshake = () => view()?.handshake;
  const supportedNames = () => {
    const v = view();
    const kinds = v?.supportedCommunityAddresses;
    if (!v?.signingOrigin || !v.serverPublisher || !Array.isArray(kinds)) return [];
    return (["hns", "ens"] as const).filter((kind) => kinds.includes(kind));
  };
  const supportedDraft = () => {
    const draft = addressDraft();
    return !dnsVerified() && draft && supportedNames().includes(draft.kind) ? draft : undefined;
  };
  const editingKind = () => {
    const current = activeScreen();
    if (current === "ens" || current === "hns") return current;
  };
  // A retained reservation owns the next step even before an origin is issued.
  const continuation = () => Boolean(view()?.selection || view()?.communityAddress);
  const returning = () => Boolean(view()?.returned || returnedSite());
  const isLive = () => continuation() && stage().page === "live";
  const storageNeedsReturn = () => isLive() && returning() && media()?.state === "empty";
  // Something new that waits for the owner opens Settings, so that it is never
  // hidden behind the finished page's button. It stays open once that is settled.
  createEffect(
    () => ({
      known: Boolean(snapshot()),
      live: isLive() && !storageNeedsReturn(),
      needs: ownerNeeds(view()),
      left: needsLeft(),
    }),
    ({ known, live, needs, left }) => {
      if (!known) return;
      if (!live) {
        // Setup finishes on this page with the good news. Publishing the .eth
        // name is the owner's next step then, not a fault.
        if (!left.length) setNeedsLeft(["ens-publish"]);
        return;
      }
      if (needs.some((need) => !left.includes(need))) setSettingsOpen(true);
      const still = left.filter((need) => need === "ens-publish" || needs.includes(need));
      if (still.length !== left.length) setNeedsLeft(still);
    },
  );
  const settingsShown = () => settingsOpen() || ownerNeeds(view()).some((need) => !needsLeft().includes(need));
  function leaveDetail() {
    setSettingsDetail(undefined);
    setSettingsOpen(true);
  }
  function closeSettings() {
    setNeedsLeft(ownerNeeds(view()));
    setSettingsOpen(false);
    window.scrollTo(0, 0);
  }
  const installRunning = () => view()?.observation?.state === "running";
  const waitingForMembers = () => Boolean(view()?.primaryChoice && !view()?.primaryReady);
  // Keep the remaining setup steps and Settings usable while access is closed.
  const shownRecheck = () => {
    const request = view()?.primaryRecheck;
    if (request && installRunning() && (!isLive() || settingsShown() || storageNeedsReturn())) return undefined;
    return request;
  };
  const operations = (kind: "registration" | "topup") =>
    view()?.enrollment?.operations.filter((op) => op.kind === kind) ?? [];
  const registrationConsumed = () => operations("registration")[0]?.state === "consumed";

  const wallet = () => {
    const signingOrigin = view()?.signingOrigin;
    if (!signingOrigin) throw new WalletError("signing-unavailable", "web2_wallet_signing_unavailable");
    return createWeb2SigningWindow({ signingOrigin });
  };
  async function checkSigningPreflight() {
    const current = snapshot();
    const targetOrigin = current?.view.signingOrigin ?? null;
    if (!current || !targetOrigin) {
      setSigningPreflightOrigin(null);
      setSigningPreflight("missing");
      return;
    }
    const attempt = ++signingPreflightAttempt;
    setSigningPreflightOrigin(null);
    setSigningPreflight("checking");
    try {
      const next = await api.send("signing-preflight", { openerOrigin: window.location.origin }, current);
      if (attempt !== signingPreflightAttempt) return;
      setNetworkWaiting(false);
      if (next.view.signingOrigin !== targetOrigin) {
        setRawSnapshot((prev) => (prev ? { ...prev, view: { ...prev.view, signingOrigin: next.view.signingOrigin } } : prev));
        setSigningPreflightOrigin(null);
        setSigningPreflight(next.view.signingOrigin ? "idle" : "missing");
        return;
      }
      setSigningPreflightOrigin(targetOrigin);
      setSigningPreflight("ready");
    } catch (e) {
      if (attempt !== signingPreflightAttempt) return;
      setSigningPreflightOrigin(null);
      // Only a fresh setup waits or stops here. A continuing one may be
      // recovering an installation or registration, which this must not cover.
      if (!continuation() && isStaleSafeObserveError(e)) {
        setNetworkWaiting(true);
        // Leaving the wallet page starts a new attempt number and ends this.
        window.setTimeout(() => {
          if (attempt === signingPreflightAttempt) void checkSigningPreflight();
        }, ACTIVATION_OBSERVE_MS);
        return;
      }
      setNetworkWaiting(false);
      if (!continuation() && stopsBeforeWallet(e)) {
        // Try again reads fresh state, and idle lets that start a new check.
        setSigningPreflight("idle");
        setFailure(stoppedFailureFromError(e, dns()?.serverHostname));
        return;
      }
      setSigningPreflight("unavailable");
    }
  }

  // The install response can be lost while the server finishes and renews
  // the first approval. Only surface a passive next screen from a saved stop.
  function savedInstallResolved() {
    const next = nextStage();
    if (next.page === "live") return true;
    const current = view();
    return next.page === "approve" && next.kind === "register" &&
      current?.installationApproved && !current.busy &&
      !current.installationUnconfirmed && installRunning();
  }

  /** A timer can fire before the page has noticed that the session ended, such
   * as after a computer's sleep. Then nothing more is asked. */
  const sessionOver = () => {
    const anchor = sessionAnchor();
    return anchor !== null && remainingSessionSeconds(anchor) <= 0;
  };

  /** Runs one server step. Unknown failures stop setup; a lost transport
   * shows the connection page; an ended pairing shows the session page. */
  async function perform(
    work: () => Promise<Web2Snapshot>,
    options: {
      readOnly?: boolean;
      /** A failure this accepts is temporary: setup keeps going on fresh state. */
      transient?: (e: unknown) => boolean;
      recovery?: Recovery;
      storageAction?: boolean;
    } = {},
  ) {
    const { readOnly, transient, recovery, storageAction } = options;
    if (busy() || (!readOnly && view()?.busy)) return false;
    if (sessionOver()) {
      setToken("");
      setFailure({ kind: "session-ended" });
      return false;
    }
    setBusy(true);
    // The work can show another page before it fails.
    const asked = shownPage();
    try {
      setSnapshot(await work());
      return true;
    } catch (e) {
      if (isWeb2SessionEnded(e)) {
        setFailure({ kind: "session-ended" });
        return false;
      }
      if (transient?.(e)) {
        try {
          setSnapshot(await api.state());
        } catch (lost) {
          setFailure({ kind: isWeb2SessionEnded(lost) ? "session-ended" : "connection-lost" });
        }
        return false;
      }
      const stopped = stoppedFailureFromError(e, dns()?.serverHostname);
      if (storageAction && !stopped.detail && isWeb2TransportError(e)) {
        stopped.detail = "Storage didn’t answer in time. Try again, or change the storage key.";
      }
      const correction = addressCorrection(stopped.code);
      if (correction) stopped.detail = correction;
      const speechBlocked = stopped.code === "web2_speech_credential_required" || stopped.code === "web2_speech_check_required";
      const storageBlocked = stopped.code === "web2_storage_check_required";
      if (stopped.code === "web2_signed_home_required") stopped.detail = stopped.message;
      // Do not offer a retry while the state read can still resolve the failure.
      const nextFailure: Failure | null = e instanceof WalletError
        ? { kind: "approval", error: e.kind, step: asked?.page === "approve" ? asked.kind : undefined }
        // The chain is sure that it failed, so the same approval is asked again.
        : stopped.code === "web2_activation_approval_failed" ? { kind: "approval", error: "failed", step: "activate" }
        : speechBlocked || storageBlocked ? null : { ...stopped, recovery, ...(storageAction ? { storageAction: true } : {}) };
      try {
        setSnapshot(await api.state());
        if (storageBlocked) setStorageDetour(true);
        if (speechBlocked) {
          if (continuation()) setSpeechDetour(true);
          else go("speech");
        }
        if (recovery?.action === "install" && nextFailure?.kind === "stopped" && savedInstallResolved()) {
          resetAttempts();
          setFailure(null);
          return true;
        }
        if (nextFailure?.kind === "approval" && nextFailure.error === "failed") {
          resetAttempts();
          setActivationLooked(true);
        }
        setFailure(nextFailure);
      } catch (lost) {
        setFailure({ kind: isWeb2SessionEnded(lost) ? "session-ended" : "connection-lost" });
      }
      return false;
    } finally {
      setBusy(false);
    }
  }
  const send = (action: Web2Action, input: Record<string, unknown> = {}) =>
    api.send(action, input, snapshot()!);

  // The opening check has just read this snapshot, so do not read it again.
  onSettled(() => {
    void perform(async () => props.opening, { readOnly: true });
  });
  createEffect(
    () => ({
      anchor: sessionAnchor(),
      ended: failure()?.kind === "session-ended",
    }),
    ({ anchor, ended }) => {
      if (!anchor || ended) return;
      const sync = () => {
        const remaining = remainingSessionSeconds(anchor);
        setSessionRemaining(remaining);
        return remaining;
      };
      if (sync() <= 0) return;
      const timer = window.setInterval(() => {
        if (sync() <= 0) window.clearInterval(timer);
      }, 1000);
      return () => window.clearInterval(timer);
    },
  );
  createEffect(
    () =>
      shouldExpireSessionLocally({
        remainingSeconds: sessionRemaining(),
        busy: busy(),
        alreadyEnded: failure()?.kind === "session-ended",
      }),
    (expired) => {
      if (!expired) return;
      setToken("");
      setFailure({ kind: "session-ended" });
    },
  );
  createEffect(
    () => failure()?.kind === "session-ended",
    (ended) => {
      if (ended) setToken("");
    },
  );
  // A reloaded tab can attach while a long host operation is still running,
  // and a saved-install stop can complete externally: poll read-only state
  // without issuing a second action. Non-install stopped screens stay quiet.
  createEffect(
    () => {
      const f = failure();
      if (view()?.primaryRecheck || (waitingForMembers() && isLive())) return !busy() && f?.kind !== "session-ended" && f?.kind !== "connection-lost";
      return shouldPollWeb2State({
        viewBusy: Boolean(view()?.busy),
        localBusy: busy(),
        failureKind: f?.kind,
        savedInstallStopped: f?.kind === "stopped" && f.recovery?.action === "install",
        storageBusyStopped: f?.kind === "stopped" && Boolean(f.storageAction),
      });
    },
    (poll) => {
      if (!poll) return;
      let cancelled = false;
      const timer = window.setInterval(() => {
        if (!cancelled && !busy() && !sessionOver()) {
          const previousFailure = failure();
          void api
            .state()
            .then((next) => {
              if (cancelled || busy() || failure() !== previousFailure) return;
              setSnapshot(next);
              if (previousFailure?.kind === "stopped" && previousFailure.recovery?.action === "install" &&
                  savedInstallResolved()) {
                resetAttempts();
                setFailure(null);
              }
            })
            .catch((e: unknown) => {
              // An ended pairing cannot recover by polling; a dropped read can.
              if (!cancelled && isWeb2SessionEnded(e)) setFailure({ kind: "session-ended" });
            });
        }
      }, 1500);
      return () => {
        cancelled = true;
        window.clearInterval(timer);
      };
    },
  );

  async function sign(data: unknown): Promise<string> {
    return signatureFrom(await wallet().signTypedData({
      expectedController: view()!.selection!.controller,
      requestDigest: hashJson(data) as Hex,
      data: data as TypedDataDefinition,
    }));
  }
  // A lost POST reply can hide a saved approval. Continue only on a matching
  // readback. A refusal or an uncertain install still takes the recovery path.
  async function submitApproval(
    action: "authorize" | "install" | "publishing-authorize",
    input: Record<string, unknown>,
    current: Web2Snapshot,
  ) {
    try {
      return await api.send(action, input, current);
    } catch (error) {
      if (!isWeb2TransportError(error) || error.status !== undefined) throw error;
      const fresh = await api.state();
      const v = fresh.view;
      requireSameSetup(current.view, v);
      if (!v.busy) {
        if (action === "authorize" && v.controllerAuthorized) return fresh;
        if (action === "install" && v.installationApproved && !v.installationUnconfirmed &&
            v.installPlan && v.installPlan.planId === input.planId && v.installPlan.planDigest === input.planDigest &&
            v.observation?.state === "running" && v.observation.planId === v.installPlan.planId &&
            v.observation.planDigest === v.installPlan.planDigest &&
            v.observation.installationId === v.installPlan.installationId) return fresh;
        if (action === "publishing-authorize" && v.publishing?.authorized &&
            v.publishing.requestDigest === input.requestDigest) return fresh;
      }
      throw error;
    }
  }
  /** Approval 3. Nothing is sent before the owner presses Approve. The press
   * reserves the signing window, fixes the limits unless another tab already
   * did, and stops before the signature if they are not the ones shown here. */
  async function approvePublishing(shown: Web2WizardView, terms: OwnerBudgetGrant): Promise<Web2Snapshot> {
    let session = sessionAnchor();
    let clockAnchor = publishingAnchor();
    let approved = shown.publishing ? shown : undefined;
    // Another tab can finish this approval first. Then there is nothing left to sign here.
    let done: Web2Snapshot | undefined;
    const requireOpen = (current: Web2Snapshot) => {
      if (!current.view.publishing?.authorized) return current;
      done = current;
      throw Error("web2_owner_review_changed");
    };
    const now = () => (clockAnchor ? publishingClockNow(clockAnchor) : Date.now() / 1000);
    const checkCurrent = () => {
      if (session && remainingSessionSeconds(session) === 0)
        throw Object.assign(Error("Setup session expired. Reload the page."), { status: 403 });
      if (now() < terms.validFrom || now() >= terms.expiresAt || expiredGrant() === terms.expiresAt)
        throw Error("web2_owner_review_changed");
    };
    const keep = (current: Web2Snapshot) => {
      if (current.sessionRemainingSeconds !== undefined) session = createSessionAnchor(current.sessionRemainingSeconds);
      if (current.serverTimeSeconds !== undefined)
        clockAnchor = clockAnchor
          ? advancePublishingClockAnchor(clockAnchor, current.serverTimeSeconds)
          : createPublishingClockAnchor(current.serverTimeSeconds);
      checkCurrent();
      return current;
    };
    const read = async () => keep(await api.state());
    /** Waits for another tab's request to end. */
    const settled = async () => {
      let current = await read();
      for (let turn = 0; current.view.busy && !current.view.publishing?.authorized && turn < 180; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        current = await read();
      }
      return current;
    };
    const prepareOnce = async (open: () => boolean) => {
      let current = requireOpen(await settled());
      requireSameSetup(shown, current.view);
      requireShownTerms(terms, current.view);
      if (current.view.publishing === null) {
        // Closing the window takes the approval back, so nothing new is saved for it.
        if (!open()) throw new WalletError("not-finished", "Signing cancelled.");
        try {
          current = keep(await api.send(
            "publishing-prepare", { ownerWallet: shown.selection!.controller, rolesReviewed: true }, current,
          ));
        } catch (error) {
          if ((error as { code?: string }).code !== "web2_revision_changed") throw error;
          current = requireOpen(await settled());
          if (current.view.publishing === null) throw error;
        }
        requireSameSetup(shown, current.view);
        requireShownTerms(terms, current.view);
      }
      publishingReview(current.view, now());
      setSnapshot(current);
      return current.view;
    };
    checkCurrent();
    let preparing: Promise<Web2WizardView> | undefined;
    const result = await wallet().signPublishing({
      checkCurrent,
      async prepare(open) {
        if (approved) requireCurrentPublishing(approved, requireOpen(await read()).view, now());
        else approved = await (preparing = prepareOnce(open));
        const { typedData, requestDigest } = approved.publishing!;
        return {
          data: typedData as unknown as TypedDataDefinition,
          requestDigest: requestDigest as Hex,
          expectedController: approved.selection!.controller as Address,
        };
      },
    }).catch((error) => {
      if (!done) throw error;
    });
    if (result?.status === "cancelled") {
      // The server may still be preparing, for this tab or another. The page stays
      // on Approve until that has ended, so it never waits without a check.
      const changed = await preparing?.then(() => undefined, (error: unknown) =>
        error instanceof Error && error.message === "web2_owner_review_changed" ? error : undefined);
      if (!done) {
        if (changed) throw changed;
        let current: Web2Snapshot | undefined;
        for (let lost = 0; !current || (current.view.busy && !current.view.publishing?.authorized); ) {
          if (current || lost) await new Promise((resolve) => setTimeout(resolve, 1_000));
          try {
            current = await api.state();
            lost = 0;
          } catch (error) {
            // One dropped read says nothing about the preparation.
            if (isWeb2SessionEnded(error) || ++lost === 5) throw error;
          }
        }
        if (current.view.publishing?.authorized) return current;
      }
    }
    if (done) return done;
    const signature = signatureFrom(result!);
    const current = await read();
    if (current.view.publishing?.authorized) return current;
    requireCurrentPublishing(approved!, current.view, now());
    return submitApproval("publishing-authorize", {
      signature, requestDigest: approved!.publishing!.requestDigest, reviewed: true,
    }, current);
  }
  async function executeActivationBatch(
    data: Web2ActivationBatchData,
    requestDigest: Hex,
  ): Promise<Hex> {
    const w = wallet();
    if (!w.sendActivationBatch) throw new WalletError("popup-blocked", "The signing window is unavailable.");
    const result = await w.sendActivationBatch({
      expectedController: view()!.selection!.controller,
      requestDigest,
      data,
    });
    if (result.status === "cancelled") throw new WalletError("not-finished", "Approval cancelled.");
    if (result.status === "error") throw walletError(result.code);
    return result.transactionHash;
  }

  // Approval 4 can have been sent although this page never got its transaction:
  // its window closed early, or another tab asked for it. So the chain is read
  // before approval 4 is offered. Preparing it reads the chain already.
  const [activationLooked, setActivationLooked] = createSignal(false);
  // The one that the wallet did return, until the server has recorded it.
  const [sent, setSent] = createSignal(sentActivation());
  const keepSent = (value: SentActivation | null) => {
    keepSentActivation(value);
    setSent(value);
  };
  /** Safe to repeat: the server takes the same transaction again. */
  async function recordActivation(activation: SentActivation): Promise<Web2Snapshot> {
    try {
      const next = await send("activation-confirm", { ...activation });
      keepSent(null);
      return next;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const readback = isTemporaryReadFailure(error) && code === "web2_activation_readback_pending";
      if (readback || isActivationPendingError(error)) {
        const fresh = await api.state();
        const saved = fresh.view.activation;
        if (saved?.transactionHash === activation.transactionHash && (!readback ||
            (saved.requestDigest === activation.requestDigest && saved.confirmedOnChain && (saved.pending || saved.live)))) {
          keepSent(null);
          return fresh;
        }
        if (readback) throw Object.assign(
          Error("We couldn’t match this approval. Stop and check the setup log on this server."),
          { status: 409, code: "web2_activation_approval_mismatch" },
        );
      }
      // It failed for good, or the server follows another tab's transaction.
      if (code === "web2_activation_approval_failed") keepSent(null);
      if (code === "web2_activation_transaction_changed") {
        keepSent(null);
        return api.state();
      }
      throw error;
    }
  }
  /** Finishes with an approval that already took effect. Null when none did. */
  async function finishSentActivation(): Promise<Web2Snapshot | null> {
    try {
      return await send("activation-reconcile");
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "web2_activation_transaction_required") return null;
      throw error;
    }
  }

  const [checkingSent, setCheckingSent] = createSignal(false);
  /** MOSS says "cancelled" whenever its window closes, also when the transaction
   * is on its way. So the chain is read for a while before it is asked again,
   * also after a reload. */
  async function awaitSentActivation(requestDigest: Hex): Promise<Web2Snapshot | null> {
    const until = askedActivationUntil(requestDigest, SENT_ACTIVATION_LOOK_MS) ?? Date.now() + SENT_ACTIVATION_LOOK_MS;
    keepAskedActivation({ requestDigest, until });
    setCheckingSent(true);
    try {
      for (;;) {
        try {
          const finished = await finishSentActivation();
          if (finished || Date.now() >= until) {
            keepAskedActivation(null);
            return finished;
          }
        } catch (error) {
          // Found and confirming: the page waits for it. Another fault says nothing yet.
          if (isActivationPendingError(error) || Date.now() >= until) throw error;
          const fresh = await api.state();
          if (fresh.view.activation?.transactionHash || fresh.view.activation?.live) {
            keepAskedActivation(null);
            return fresh;
          }
          setSnapshot(fresh);
        }
        await new Promise((resolve) => setTimeout(resolve, OBSERVE_MS));
      }
    } finally {
      setCheckingSent(false);
    }
  }

  // Where a fresh or reloaded session resumes before enrollment: the earliest
  // incomplete step. Afterwards the operator owns navigation.
  const activeScreen = (): Screen => {
    if (view()?.primaryDraftStage) return "name";
    const chosen = screen();
    if (chosen) return chosen;
    return openingScreen({
      name: Boolean(communityName()),
      storage: storageReady() && !pending(),
      // A renamed community returns to Domains, which saves the new name.
      domain: view()?.primaryChoice ? "verified" : dnsVerified()
        ? dns()?.selection?.name === communityName() ? "verified" : "none"
        : dns()?.selection ? "unverified" : "none",
      speech: speechKey.accepted() && !speechKey.pending(),
      speechRequired: speechRequired() || (speech() != null && speechKey.pending() !== null),
    });
  };
  createEffect(
    () => ({
      screen: view()?.primaryRecheck?.challenge ? "wallet" : activeScreen(),
      publisher: Boolean(view()?.serverPublisher),
      signingOrigin: view()?.signingOrigin ?? null,
    }),
    ({ screen: currentScreen, publisher, signingOrigin }) => {
      if (currentScreen !== "wallet") {
        signingPreflightAttempt++;
        setSigningPreflightOrigin(null);
        setSigningPreflight("idle");
        return;
      }
      if (!publisher && !view()?.primaryRecheck?.challenge) return;
      if (!signingOrigin) {
        signingPreflightAttempt++;
        setSigningPreflightOrigin(null);
        setSigningPreflight("missing");
        return;
      }
      const state = signingPreflight();
      const originChanged = state === "ready" && signingPreflightOrigin() !== signingOrigin;
      if (state === "idle" || state === "missing" || originChanged) {
        void checkSigningPreflight();
      }
    },
  );
  function go(next: Screen) {
    setFailure(null);
    setDomainError(undefined);
    setDnsCheckFailed(false);
    setHandshakeCheckFailed(false);
    if (addressDraft() && !supportedDraft()) {
      setAddressDraft(undefined);
      if (next === "wallet" || next === "speech") next = "addresses";
    }
    setAddressError(undefined);
    setToken("");
    setStorageError(undefined);
    speechKey.clear();
    setConnectError(undefined);
    setRefusedWallet(undefined);
    if (next === "add-domain") setDomainDraft(hostname() || (dns()?.serverHostname ?? ""));
    setScreen(next);
    window.scrollTo(0, 0);
  }
  const rail: Record<Exclude<SetupStep, "approve">, Screen> = {
    name: "name",
    storage: "storage",
    addresses: "addresses",
    speech: "speech",
  };
  const nav = {
    get steps() {
      return setupSteps(speechRequired());
    },
    open: (step: SetupStep) => {
      if (view()?.primaryDraftStage || step === "approve" || busy() || view()?.busy) return;
      if (step === "speech" && !speechRequired()) return;
      if (continuation()) {
        speechKey.clear();
        if (step === "storage") {
          openStorageDetour();
        }
        if (step === "speech") {
          setToken("");
          setStorageError(undefined);
          setStorageDetour(false);
          setSpeechDetour(true);
        }
        return;
      }
      go(rail[step]);
    },
    canOpen: (step: SetupStep) =>
      !view()?.primaryDraftStage &&
      (step !== "speech" || speechRequired()) &&
      (continuation() ? step === "storage" || step === "speech" : step !== "approve"),
  };

  // Domain records -------------------------------------------------------
  // Full names only: the zone apex is not known (a host may sit several
  // labels below it, or in a delegated zone), so no name is shortened.
  const fullName = (name: string) => name.replace(/\.$/, "");
  const TXT_STATUSES: Partial<Record<string, DnsRecordStatus>> = {
    verified: "found",
    unanswered: "not-found",
    mismatch: "mismatch",
    expired: "changed",
  };
  const records = (): DnsRecordView[] => {
    const d = dns();
    if (!d?.challenge) return [];
    const list: DnsRecordView[] = [
      {
        type: "TXT",
        name: fullName(d.challenge.txtName),
        value: d.challenge.value,
        status: TXT_STATUSES[d.control],
      },
    ];
    if (d.serverIpv4)
      list.push({
        type: "A",
        name: fullName(hostname()),
        value: d.serverIpv4,
        status:
          d.routing === "answers"
            ? d.routingAddresses.includes(d.serverIpv4) ? "found" : "points-elsewhere"
            : d.routing === "absent" ? "not-found" : undefined,
      });
    return list;
  };
  /** The A record was looked up, and it is missing or names another server. */
  const pointsAway = (): DomainStatus | undefined => {
    const status = dnsVerified() ? records().find((record) => record.type === "A")?.status : undefined;
    return status === "not-found" || status === "points-elsewhere" ? status : undefined;
  };
  async function selectDomain() {
    const next = domainDraft().trim().toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(next) || next.endsWith(".eth")) return setDomainError("invalid");
    const own = dns()?.serverHostname;
    if (own && next !== own) return setDomainError("other-server");
    if (await perform(() => send("dns-select", { name: communityName(), hostname: next }))) go("records");
  }
  async function checkDomain() {
    setDnsCheckFailed(false);
    if (!(await perform(() => send("dns-check")))) return;
    const control = dns()?.control;
    if (control === "verified") {
      setAddressDraft(undefined);
      // Ownership is shown, but members would not reach this server yet.
      if (!pointsAway()) go("addresses");
    } else setDnsCheckFailed(control === "unavailable");
  }
  const handshakeConnectRecords = (): readonly HandshakeConnectRecord[] => {
    const h = handshake();
    if (!h) return [];
    if (h.check && h.check.state !== "unavailable") {
      return h.check.records;
    }
    return h.records;
  };
  const handshakeStatus = (): "matched" | "unconfirmed" | "not-found" | "wrong" | undefined => {
    const state = handshake()?.check?.state;
    return state && state !== "unavailable" ? state : undefined;
  };
  async function checkHandshake() {
    setHandshakeCheckFailed(false);
    if (!(await perform(() => send("handshake-check")))) return;
    const outcome = view()?.outcome;
    const state = outcome?.action === "handshake-check" ? outcome.state : handshake()?.check?.state;
    setHandshakeCheckFailed(state === "unavailable");
  }
  async function removeDomain() {
    const challenge = dns()?.challenge?.value;
    if (busy() || !dnsVerified() || !challenge) return;
    if (await perform(() => send("dns-clear", { hostname: hostname(), challenge }))) {
      setAddressDraft(undefined);
      go("addresses");
    }
  }
  function chooseDomain(kind: NameKind | "web") {
    if (kind === "web") {
      go(dns()?.selection && (!dnsVerified() || pointsAway()) ? "records" : "add-domain");
    } else if (supportedNames().includes(kind)) go(kind);
  }
  async function leaveAddresses() {
    // Keep an existing hostname and its proof when the saved name changes.
    const selection = dns()?.selection;
    const next = !speechRequired() || speechKey.accepted() ? "wallet" : "speech";
    if (view()?.primaryChoice || supportedDraft()) return go(next);
    if (!dnsVerified()) return;
    if (selection && communityName() !== selection.name)
      if (!(await perform(() => send("dns-select", { name: communityName(), hostname: selection.hostname }))))
        return;
    go(next);
  }

  // Media storage --------------------------------------------------------
  const storageDone = () => {
    const outcome = storageOutcome();
    if (outcome?.state === "saved" && outcome.notRemoved?.length) setStorageLeft(outcome.notRemoved);
    setToken("");
    setStorageError(undefined);
    setStorageCheckError(undefined);
    if (continuation()) {
      resetAttempts();
      setFailure(null);
      setStorageDetour(false);
      // A name waiting for storage can be published with the new key.
      if (ensMirrorOpen()) openEns();
    } else
      go(
        afterStorage({
          address: Boolean(view()?.primaryChoice || supportedDraft()) || (dnsVerified() && dns()?.selection?.name === communityName()),
          speech: speechKey.accepted(),
          speechRequired: speechRequired(),
        }),
      );
  };
  function openStorageDetour() {
    if (busy() || view()?.busy) return;
    setToken("");
    setStorageError(undefined);
    setStorageCheckError(undefined);
    setSpeechDetour(false);
    setStorageDetour(true);
  }
  async function checkLiveStorage() {
    if (busy() || view()?.busy || media()?.state !== "saved") return;
    setStorageCheckError(undefined);
    setCheckingStorage(true);
    setBusy(true);
    try {
      const snap = await send("storage-check");
      setSnapshot(snap);
    } catch (e) {
      if (isWeb2SessionEnded(e)) {
        setFailure({ kind: "session-ended" });
        return;
      }
      const stopped = stoppedFailureFromError(e);
      const message = !stopped.detail && isWeb2TransportError(e)
        ? "Storage didn’t answer in time. Try again, or change the storage key."
        : stopped.message;
      setStorageCheckError({ message, code: stopped.code });
      try {
        setSnapshot(await api.state());
      } catch (lost) {
        if (isWeb2SessionEnded(lost)) setFailure({ kind: "session-ended" });
      }
    } finally {
      setCheckingStorage(false);
      setBusy(false);
    }
  }
  async function saveStorage(
    oldStorageGone = false,
    retrySave?: { token: string; requestId: string; baseGeneration: number | null },
  ) {
    if (busy() || view()?.busy) return;
    const mustEnter = storageError() === "changed" || storageError() === "not-saved" || storageError() === "empty";
    setStorageError(undefined);
    const entered = retrySave ? retrySave.token : token().trim();
    if (!entered) {
      if (mustEnter) {
        setStorageError("empty");
        return;
      }
      if (storageReady() && media()?.observation?.outcome !== "unavailable") return storageDone();
      if (media()?.state === "saved" && (media()?.observation?.outcome === "unavailable" || media()?.configurationMissing)) {
        if (await perform(() => send("storage-check"), { storageAction: true })) {
          const outcome = storageOutcome();
          if (outcome?.state === "ok" && !media()?.configurationMissing) storageDone();
          else if (outcome?.state === "declined")
            setStorageError(
              outcome.reason === "plan-full"
                ? "plan-full"
                : outcome.reason === "bucket-refused"
                  ? "bucket-refused"
                  : "rejected",
            );
          else if (outcome?.state === "unavailable") setStorageError("unreachable");
        }
        return;
      }
      setStorageError("empty");
      return;
    }
    let requestId: string;
    if (retrySave) {
      requestId = retrySave.requestId;
    } else {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      requestId = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    retainPendingRequest(requestId);
    setPending(requestId);
    setToken("");
    const baseGeneration = retrySave
      ? retrySave.baseGeneration
      : media()?.state === "saved"
        ? (media()?.generation ?? null)
        : null;
    // Only a lost answer (transport failure or uncoded reply) is reconciled;
    // a coded server refusal is final and never triggers a second try on its own.
    // A retry keeps the original baseGeneration so it never overwrites a newer key.
    let needsReconcile = false;
    let generationChanged = false;
    const retryRecovery: Recovery = {
      action: "storage-save",
      retry: () => {
        void saveStorage(oldStorageGone, { token: entered, requestId, baseGeneration });
      },
    };
    const saved = await perform(
      () =>
        send("storage-save", {
          token: entered,
          requestId,
          baseGeneration,
          ...(oldStorageGone ? { oldStorageGone } : {}),
        }),
      {
        storageAction: true,
        recovery: retryRecovery,
        transient: (error) => {
          const refusal = saveRefusal(error);
          if (refusal?.settled && refusal.code === "media_storage_generation_changed") {
            generationChanged = true;
            return true;
          }
          if (!isWeb2TransportError(error) && stoppedFailureFromError(error).code !== undefined) return false;
          needsReconcile = true;
          return true;
        },
      },
    );
    if (!saved) {
      if (needsReconcile) {
        if (!failure()) await reconcileStorage(requestId);
      } else {
        clearPendingRequest();
        setPending(null);
        if (generationChanged && !failure()) {
          if (continuation()) setStorageDetour(true);
          else setScreen("storage");
          setStorageError("changed");
        }
      }
      return;
    }
    const outcome = storageOutcome();
    clearPendingRequest();
    setPending(null);
    if (outcome?.state === "saved") storageDone();
    else {
      // Nothing was saved. The key stays, to correct it or to try again.
      setToken(entered);
      setStorageError(
        outcome?.state === "declined"
          ? outcome.reason === "plan-full"
            ? "plan-full"
            : outcome.reason === "bucket-refused"
              ? "bucket-refused"
              : "rejected"
          : outcome?.state === "other-bucket"
            ? "other-bucket"
            : outcome?.action === "storage-save" && outcome.state === "unavailable" && outcome.unreadable
              ? "unreadable"
              : "unreachable",
      );
    }
  }
  /** Settles a save whose reply was lost, by its retained request id. */
  async function reconcileStorage(requestId: string) {
    const recovery: Recovery = { action: "storage-reconcile", requestId };
    if (view()?.busy) {
      setFailure({ kind: "stopped", message: "Setup is continuing in another tab.", recovery, storageAction: true });
      return;
    }
    if (!(await perform(() => send("storage-reconcile", { requestId }), { recovery, storageAction: true }))) return;
    if (pending() === requestId) {
      clearPendingRequest();
      setPending(null);
    }
    if (storageOutcome()?.state === "saved") storageDone();
    else {
      if (continuation()) setStorageDetour(true);
      else setScreen("storage");
      setStorageError("not-saved");
    }
  }
  // Required community speech key ----------------------------------------
  async function speechAct(
    action: "speech-save" | "speech-check" | "speech-reconcile",
    input: Record<string, unknown>,
    onFailure: (refusal: SaveRefusal | undefined) => void,
  ): Promise<Web2SpeechOutcome | null> {
    setBusy(true);
    try {
      const snap = await send(action, input);
      setSnapshot(snap);
      const reply = snap.view.outcome;
      if (reply?.action.startsWith("speech-")) return reply as Web2SpeechOutcome;
      onFailure(undefined);
      return null;
    } catch (e) {
      if (isWeb2SessionEnded(e)) {
        setFailure({ kind: "session-ended" });
        return null;
      }
      // A snapshot can refresh the key generation but cannot answer this
      // request. Show the warning now and keep mutations blocked during the read.
      const refused = saveRefusal(e);
      if (action !== "speech-check" && !refused) setRecoveringSpeechSave(true);
      onFailure(refused);
      try {
        setSnapshot(await api.state());
      } catch (lost) {
        setRecoveringSpeechSave(false);
        if (isWeb2SessionEnded(lost)) setFailure({ kind: "session-ended" });
      }
      return null;
    } finally {
      setBusy(false);
    }
  }

  // Community Telegram bot (once live) -----------------------------------
  const telegramBusy = () => busy() || Boolean(view()?.busy);
  const skippedTelegram = () => telegramSkipped() || Boolean(telegram()?.stepSkipped);
  /** One ENS action. Null means that it was not sent or the session ended. */
  async function ensMirrorAct(
    action: Web2EnsMirrorOutcome["action"],
    input: object,
  ): Promise<{ outcome: Web2EnsMirrorOutcome } | { code?: string } | null> {
    if (busy() || Boolean(view()?.busy)) return null;
    setBusy(true);
    try {
      const snap = await send(action, { ...input });
      setSnapshot(snap);
      const reply = snap.view.outcome;
      return reply?.action === action ? { outcome: reply as Web2EnsMirrorOutcome } : {};
    } catch (e) {
      if (isWeb2SessionEnded(e)) {
        setFailure({ kind: "session-ended" });
        return null;
      }
      const code = stoppedFailureFromError(e).code;
      await readEnsAgain();
      return code ? { code } : {};
    } finally {
      setBusy(false);
    }
  }
  async function readEnsAgain(): Promise<boolean> {
    try {
      setSnapshot(await api.state());
      return true;
    } catch (lost) {
      if (isWeb2SessionEnded(lost)) setFailure({ kind: "session-ended" });
      return false;
    }
  }
  function openEns() {
    setEnsPublish(undefined);
    setEnsRefused(undefined);
    setEnsCheckFailed(false);
    setEnsQuiet(false);
    const last = ensPage()?.check;
    setEnsSeen(last === "unavailable" ? undefined : last);
    setEnsFollowing(last === "missing");
    setEnsMirrorOpen(true);
    // Storage or the site can have changed since the last read. This only reads.
    if (ensPage()?.blocked || view()?.ensMirror?.trackingTarget) void ensMirrorAct("ens-refresh", {});
  }
  async function publishEns() {
    const input = ensPage()?.publishInput;
    if (!input || ensPublish()?.state === "publishing") return;
    setEnsRefused(undefined);
    setEnsPublish({ state: "publishing" });
    // The server does one thing at a time, so a look that is out ends first.
    await ensLook;
    if (busy() || Boolean(view()?.busy)) return void setEnsPublish(undefined);
    const result = await ensMirrorAct("ens-publish", input);
    if (result && "outcome" in result && result.outcome.action === "ens-publish") {
      setEnsPublish(
        result.outcome.state === "unavailable" && view()?.ensMirror?.targetIssue !== "unconfirmed"
          ? { state: "failed", code: result.outcome.errorCode } : undefined,
      );
      return;
    }
    const refused = result && "code" in result ? ensRefusal(result.code) : undefined;
    setEnsRefused(refused);
    // A page that is no longer due was published, although its reply was lost.
    const needsCheck = ensPage()?.publishInput || view()?.ensMirror?.targetIssue === "unconfirmed";
    setEnsPublish(refused || !result || !needsCheck ? undefined : { state: "unconfirmed" });
  }
  /** Recheck the target without repeating the write. */
  async function checkEnsPublish() {
    setEnsPublish({ state: "checking" });
    const read = await ensMirrorAct("ens-refresh", {});
    setEnsPublish(read && "outcome" in read ? undefined : { state: "unconfirmed" });
  }
  /** The record can take a while to be seen: the owner confirms it in another
   * app, and the network settles it. */
  const ENS_PATIENCE_MS = 20 * 60_000;
  let ensLook: Promise<unknown> | undefined;
  let ensChecks: Checking | undefined;
  /** One read of the name's record. It publishes nothing. */
  async function lookAtEns(): Promise<boolean | "quiet"> {
    if (ensPublish()?.state === "publishing") return false;
    const look = ensMirrorAct("ens-check", {});
    ensLook = look;
    const result = await look;
    ensLook = undefined;
    // Something else was running, or the session ended.
    if (!result) return false;
    const outcome =
      "outcome" in result && result.outcome.action === "ens-check" ? result.outcome.outcome : "unavailable";
    setEnsCheckFailed(outcome === "unavailable");
    if (outcome === "unavailable") throw new Error("the name could not be read");
    setEnsSeen(outcome);
    if (outcome === "missing") return false;
    const mirror = view()?.ensMirror;
    if (outcome === "elsewhere" || !mirror || !ensMirrorIsConnected(mirror)) return "quiet";
    setEnsFollowing(false);
    return true;
  }
  createEffect(
    () => ensMirrorOpen() && ensFollowing(),
    (active) => {
      if (!active) return;
      const checks = checkUntilAnswered({ ask: lookAtEns, patienceMs: ENS_PATIENCE_MS, onQuiet: setEnsQuiet });
      ensChecks = checks;
      return () => {
        checks.stop();
        ensChecks = undefined;
      };
    },
  );
  function checkEns() {
    setEnsCheckFailed(false);
    if (ensChecks) return ensChecks.again();
    setEnsQuiet(false);
    setEnsFollowing(true);
  }
  const ensLooking = () => ensFollowing() && !ensQuiet();
  /** While the page looks, the last real answer stays. */
  const ensCheckShown = () => {
    const last = ensPage()?.check;
    if (last === "found") return last;
    if (!ensLooking() && (ensCheckFailed() || last === "unavailable")) return "unavailable";
    // A right record alone is not Connected; what is missing is named above.
    const seen = ensSeen();
    return seen === "found" ? undefined : seen;
  };
  /** The optional step before the finish page. */
  const telegramStep = () => offersTelegramStep({ telegram: telegram(), skipped: skippedTelegram(), returned: returning() });
  async function telegramAct(
    action: "telegram-connect" | "telegram-check" | "telegram-disconnect" | "telegram-skip",
    input: Record<string, unknown>,
    onRefused?: (refusal: TelegramRefusal) => void,
  ): Promise<Web2TelegramOutcome | null> {
    if (telegramBusy()) return null;
    setBusy(true);
    try {
      const snap = await send(action, input);
      setSnapshot(snap);
      const reply = snap.view.outcome;
      return reply?.action.startsWith("telegram-") ? (reply as Web2TelegramOutcome) : null;
    } catch (e) {
      if (isWeb2SessionEnded(e)) {
        setFailure({ kind: "session-ended" });
        return null;
      }
      const refused = telegramSaveError(e);
      const connecting = action === "telegram-connect";
      if (action !== "telegram-disconnect") {
        // A refused check leaves the earlier save to check again.
        setTelegramError(refused && { ...refused, settled: refused.settled && connecting });
      }
      if (refused?.settled) {
        if (connecting) {
          clearPendingTelegramRequest();
          setPendingTelegram(null);
        }
        onRefused?.(refused);
      }
      try {
        setSnapshot(await api.state());
      } catch (lost) {
        if (isWeb2SessionEnded(lost)) setFailure({ kind: "session-ended" });
      }
      return null;
    } finally {
      setBusy(false);
    }
  }
  const activeTelegramScreen = (): "live" | "connect" | "bot" => {
    const chosen = telegramScreen();
    if (chosen !== "auto") return chosen;
    const tg = telegram();
    if (tg?.state === "disconnecting") return "bot";
    if (tg?.state === "connected" && tg.cleanupPending && (telegramCleanupAutoTried() || tg.cleanupCustodyMissing))
      return "bot";
    const requested = Boolean(pendingTelegram()) && pendingTelegram() !== leftTelegram();
    return opensTelegramFirst({ telegram: tg, skipped: skippedTelegram(), requested, returned: returning() }) ? "connect" : "live";
  };
  /** Leaving a save does not answer it: its request is kept for the next
   * visit to the page. */
  function leaveTelegram() {
    const requestId = pendingTelegram();
    if (requestId) {
      retainLeftTelegramRequest(requestId);
      setLeftTelegram(requestId);
    }
    setTelegramToken("");
    setTelegramError(undefined);
    setTelegramScreen("live");
  }
  async function skipTelegram() {
    setTelegramSkipped(true);
    leaveTelegram();
    // If it could not be saved, the next visit asks again. That is no fault of a bot.
    if (!(await telegramAct("telegram-skip", {}))) setTelegramError(undefined);
  }
  async function retryTelegramCleanup() {
    setSettingsOpen(true);
    setTelegramError(undefined);
    await telegramAct("telegram-check", {});
  }
  // Bounded automatic cleanup retry once per page load when a confirmed
  // replacement still has a retired bot webhook awaiting deletion.
  createEffect(
    () =>
      Boolean(
        snapshot() &&
          continuation() &&
          stage().page === "live" &&
          telegram()?.state === "connected" &&
          telegram()?.cleanupPending &&
          !telegram()?.cleanupCustodyMissing &&
          !telegram()?.pendingReplacement &&
          !telegramCleanupAutoTried() &&
          !busy() &&
          !failure(),
      ),
    (shouldRetry) => {
      if (!shouldRetry) return;
      setTelegramCleanupAutoTried(true);
      void telegramAct("telegram-check", {});
    },
  );
  const telegramSave = () => ({
    busy: telegramBusy(),
    entered: Boolean(telegramToken().trim()),
    requested: Boolean(pendingTelegram()),
    confirmed: confirmedTelegram() === pendingTelegram(),
    staged: Boolean(telegram()?.state === "pending" || telegram()?.pendingReplacement),
    error: telegramError(),
  });
  const telegramPending = () => telegramSave().requested || telegramSave().staged;

  /** The runner answered this save: it keeps the token, not yet connected. */
  function confirmTelegram(requestId: string) {
    retainConfirmedTelegramRequest(requestId);
    setConfirmedTelegram(requestId);
  }
  async function saveTelegram(takeOver = false) {
    if (telegramBusy()) return;
    const entered = telegramToken().trim();
    const tg = telegram();
    const pendingId = pendingTelegram();
    const confirming = confirmsTelegramSave(telegramSave()) || (takeOver && !entered && telegramPending());
    // The optional step ends on the finished page, any other save in Settings.
    if (!telegramStep()) setSettingsOpen(true);
    setTelegramError(undefined);
    // Only an answer leaves this page, whatever a fresh state says.
    setTelegramScreen("connect");
    if (confirming) {
      const outcome = await telegramAct("telegram-check", {
        ...(pendingId ? { requestId: pendingId } : {}),
        ...(takeOver ? { takeOver: true } : {}),
      });
      if (!outcome) return;
      if (outcome.state === "connected") {
        clearPendingTelegramRequest();
        setPendingTelegram(null);
        setTelegramReplacing(false);
        if (outcome.cleanupPending) {
          setTelegramCleanupAutoTried(true);
          setTelegramScreen("bot");
        } else {
          setTelegramScreen(telegram()?.polling ? "bot" : "live");
        }
      } else if (outcome.state === "in-use") {
        setTelegramError({ message: "", settled: true, otherWebhook: outcome.otherWebhook });
      } else if (outcome.state === "not-saved") {
        clearPendingTelegramRequest();
        setPendingTelegram(null);
        setTelegramError("not-saved");
      } else if (outcome.state === "declined") {
        clearPendingTelegramRequest();
        setPendingTelegram(null);
        setTelegramError("rejected");
      } else if (outcome.state === "unavailable") {
        setTelegramError("unreachable");
      } else if (outcome.state === "unconfirmed" && pendingId) {
        confirmTelegram(pendingId);
      }
      return;
    }
    if (!entered) {
      setTelegramError("empty");
      return;
    }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const requestId = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    retainPendingTelegramRequest(requestId);
    setPendingTelegram(requestId);
    setTelegramToken("");
    const baseGeneration = tg?.generation ?? 0;
    const outcome = await telegramAct("telegram-connect", { botToken: entered, requestId, baseGeneration, ...(takeOver ? { takeOver: true } : {}) }, (refused) => {
      // Nothing was saved, so the token stays. Another tab's bot needs a reload.
      if (refused.code !== "web2_telegram_generation_changed") setTelegramToken(entered);
    });
    if (!outcome) return;
    if (outcome.state === "connected") {
      clearPendingTelegramRequest();
      setPendingTelegram(null);
      setTelegramReplacing(false);
      if (outcome.cleanupPending) {
        setTelegramCleanupAutoTried(true);
        setTelegramScreen("bot");
      } else {
        setTelegramScreen(telegram()?.polling ? "bot" : "live");
      }
      return;
    }
    if (outcome.state === "unconfirmed") {
      confirmTelegram(requestId);
      return;
    }
    clearPendingTelegramRequest();
    setPendingTelegram(null);
    setTelegramToken(entered);
    setTelegramError(
      outcome.state === "in-use" ? { message: "", settled: true, otherWebhook: outcome.otherWebhook }
      : outcome.state === "declined" ? "rejected" : "unreachable",
    );
  }
  async function disconnectTelegram() {
    const tg = telegram();
    if (!tg || (tg.state !== "connected" && tg.state !== "disconnecting")) return;
    setTelegramError(undefined);
    setTelegramDisconnectFailed(null);
    setTelegramChanged(false);
    let disconnectRefused: TelegramRefusal | undefined;
    const outcome = await telegramAct(
      "telegram-disconnect",
      { baseGeneration: tg.generation },
      (refused) => {
        disconnectRefused = refused;
      },
    );
    if (outcome?.state === "disconnected" || telegram()?.state === "disconnected") {
      clearPendingTelegramRequest();
      setPendingTelegram(null);
      setTelegramReplacing(false);
      setTelegramToken("");
      setTelegramError(undefined);
      setTelegramDisconnectFailed(null);
      setTelegramChanged(false);
      setTelegramScreen("live");
      setSettingsOpen(true);
      return;
    }
    if (
      disconnectRefused?.code === "web2_telegram_generation_changed" ||
      (telegram()?.state === "connected" && telegram()?.generation !== tg.generation)
    ) {
      setTelegramChanged(true);
      return;
    }
    if (disconnectRefused?.settled) return;
    if (!outcome || outcome.state === "unconfirmed") {
      setTelegramDisconnectFailed(tg.generation);
      return;
    }
  }
  // Saves made on this page settle in saveStorage instead.
  const lostSave = pendingRequest();
  let lostSaveChecked = false;
  createEffect(
    () => Boolean(lostSave && snapshot() && pending() === lostSave && !busy() && !failure()),
    (ready) => {
      if (!ready || lostSaveChecked) return;
      lostSaveChecked = true;
      void reconcileStorage(lostSave!);
    },
  );
  const storageExpectedBucket = () => {
    const outcome = storageOutcome();
    return outcome?.action === "storage-save" && outcome.state === "other-bucket" ? outcome.bucket : undefined;
  };
  const storageCheckReason = () => {
    const outcome = storageOutcome();
    return outcome?.action === "storage-check" && outcome.state === "declined" ? outcome.reason : undefined;
  };
  const storagePageError = () =>
    storageError() ??
    (media()?.observation?.outcome === "declined"
      ? "rejected"
      : media()?.state === "saved" && media()?.observation?.outcome === "unavailable"
        ? "saved-unchecked"
        : media()?.state === "saved" && media()?.configurationMissing
          ? "missing-config"
          : undefined);

  // Wallet and enrollment ------------------------------------------------
  /** `another` signs out of MOSS first, so that the owner can choose. */
  async function connectAndPrepare(another = false) {
    const currentOrigin = view()?.signingOrigin ?? null;
    if (
      continuation() ||
      busy() ||
      view()?.busy ||
      !currentOrigin ||
      signingPreflight() !== "ready" ||
      signingPreflightOrigin() !== currentOrigin
    ) return;
    // The key can be declined after its step, by a check in another window.
    if (!storageReady()) return go("storage");
    const draft = supportedDraft();
    if (addressDraft() ? !draft : !view()?.primaryChoice && !dnsVerified()) {
      const displacedByDomain = Boolean(addressDraft() && dnsVerified());
      go("addresses");
      if (displacedByDomain) setAddressError(addressCorrection("web2_verified_domain_selected"));
      return;
    }
    await chooseWallet({ another, draft });
  }
  /** Approval 1 shows the connected wallet. Until it is signed, the owner can
   * drop that choice and connect another account in the same window. */
  async function useAnotherWallet() {
    if (busy() || view()?.busy || !view()?.walletChangeAvailable) return;
    setScreen("wallet");
    setFailure(null);
    await chooseWallet({ another: true, clear: true });
  }
  /** Until Approval 1 is signed, everything entered can still be corrected. */
  async function backFromRegister() {
    if (await perform(() => send("selection-clear"))) go("name");
  }
  async function chooseWallet(input: { another: boolean; clear?: boolean; draft?: CommunityAddress }) {
    const { another, clear, draft } = input;
    const primary = view()?.primaryChoice;
    setConnectError(undefined);
    setAddressError(undefined);
    setRefusedWallet(undefined);
    let connected: string | undefined;
    await perform(async () => {
      // A partial or conflicting choice must not fall back to ordinary or hosted setup.
      if (primary !== undefined && (draft || primary?.hostnameMode !== "hns-primary" || !primary.hostname))
        throw Error("hns_primary_selection_invalid");
      let refused: unknown;
      let clearing: Promise<void> | undefined;
      // The window is already open here. A refusal closes it before MOSS signs out.
      const before = () =>
        (clearing = send("selection-clear").then(setSnapshot).catch((e: unknown) => {
          refused = e;
          throw e;
        }));
      const signing = wallet();
      const account = await (another ? signing.connectAnother!(clear ? before : undefined) : signing.connect()).catch(
        async (e: unknown) => {
          // A window closed early can leave the clear unfinished. Read state after it.
          await clearing?.catch(() => {});
          if (refused !== undefined) throw refused;
          throw walletError(e instanceof Error ? e.message : "web2_wallet_unavailable");
        },
      );
      // Clear invalidates the reviewed placement, even for the same wallet.
      if (clear && view()?.primaryDraftStage) return snapshot()!;
      connected = account.address;
      const required = view()!.requiredController;
      if (required && account.address.toLowerCase() !== required)
        throw Object.assign(new Error("This server is set up for a different wallet."), { status: 409, code: DIFFERENT_WALLET });
      return send("prepare", {
        controller: account.address,
        publisher: view()!.serverPublisher?.address ?? "",
        noticeAccepted: true,
        ...(draft && { communityAddress: draft }),
        ...(primary && { hostnameMode: primary.hostnameMode, hostname: primary.hostname }),
      });
    });
    const f = failure();
    if (f?.kind === "stopped" && f.code === DIFFERENT_WALLET && connected && !continuation()) {
      setFailure(null);
      setRefusedWallet(connected);
      return;
    }
    // perform has reread the host. A retained choice must resume in place.
    const correction = f?.kind === "stopped" && addressCorrection(f.code);
    if (draft && correction && !continuation()) {
      setFailure(null);
      if (!supportedDraft()) go("addresses");
      setAddressError(correction);
      return;
    }
    // Approval 1 shows its own error when the earlier choice is still saved.
    if (f?.kind === "approval" && f.error !== "expired" && f.error !== "failed" && !continuation()) {
      setFailure(null);
      setConnectError(f.error === "wrong-wallet" ? "not-finished" : f.error);
    }
  }

  /** How often a pending chain operation is observed again. */
  const OBSERVE_MS = 3000;
  /** Consecutive temporary (503) observation failures tolerated, such as a
   * receipt not yet confirmed by the service. */
  const OBSERVE_TEMPORARY_LIMIT = 5;
  const temporaryFailures = new Map<string, number>();
  /** How long a host that is not running is observed before setup stops:
   * the Linux apply's own container start timeout (120 s) plus its ingress
   * readiness wait (INSTALLATION_INGRESS_WAIT_MS, 210 s). Observation only;
   * a reload or Try again observes for another budget. */
  const INSTALL_STARTUP_BUDGET_MS = 330_000;
  /** How long the one status read after a lost registration reply is asked
   * again while the service answers with a temporary failure. */
  const STATUS_REREAD_BUDGET_MS = 60_000;
  /** Sending takes seconds. Once included, the server's read finds it at once. */
  const SENT_ACTIVATION_LOOK_MS = 30_000;
  const CHECKING_SENT = { kind: "activating-activities", line: "Checking whether it was sent." } as const;
  const rereadSince = new Map<string, number>();
  /** When this page entered each bounded step. */
  const observedSince = new Map<string, number>();
  /** Consecutive revision refusals per step (another client moved first). */
  const conflicted = new Map<string, number>();
  /** Most extra wait after a refusal, so two tabs on one step fall out of step. */
  const CONFLICT_SPREAD_MS = 1000;
  /** How often a step without its own follow-up was asked for again. */
  const repeated = new Map<string, number>();
  /** Refused steps whose state was read again after that wait. */
  const reread = new Set<string>();
  /** Every expected recipient has a sent top-up. */
  const fundingSent = (v: Web2Snapshot["view"]) => {
    const topups = v.enrollment?.operations.filter((op) => op.kind === "topup") ?? [];
    return topups.length >= v.recipients.length && topups.every((op) => op.state !== "planned" && op.state !== "signed");
  };
  /** Sends a chain mutation. When the hosted acknowledgement was lost, the
   * runner answers 200 with phase "unknown": read enrollment status once
   * before any decision, so nothing is resent on a guess. The runner's
   * reconcile is a status read only once a registration row exists; without
   * one it redeems, so no follow-up is sent and the unsettled step stops for
   * Try again. */
  async function sendChecked(action: "topup" | "redeem" | "reconcile") {
    const next = await send(action);
    const statusOnly = next.view.enrollment?.operations.some((op) => op.kind === "registration");
    return next.view.phase === "unknown" && statusOnly ? api.send("reconcile", {}, next) : next;
  }
  /** Sends the funding mutation once. If its outcome is unknown or refused,
   * reads enrollment status first and never resends on its own: only a
   * dispatched result continues; otherwise setup stops for Try again. */
  async function fund() {
    try {
      const next = await sendChecked("topup");
      return next;
    } catch (refused) {
      const fresh = await api.state().catch(() => null);
      if (fresh && !fresh.view.busy) {
        const checked = await api.send("reconcile", {}, fresh).catch(() => null);
        if (checked && fundingSent(checked.view)) return checked;
      }
      throw refused;
    }
  }
  /** The page the continuation needs now, from the snapshot alone. */
  type Stage =
    | {
        page: "wait";
        kind: WaitKind;
        line?: string;
        /** A step to run once, by key. Afterwards, if the page still asks for
         * it: `every` repeats a read-only observation after that many
         * milliseconds while the server is idle; `unsettled` stops setup with
         * that reason, so Try again runs the step once more. `rereads` asks a
         * read again for that many milliseconds while it fails temporarily.
         * Mutations never repeat on a timer. */
        auto?: [
          string,
          () => Promise<Web2Snapshot>,
          then?:
            | { every: number; budget?: number; unsettled?: string; unsettledCode?: string; retry?: () => Promise<Web2Snapshot>; recovery?: typeof installRecovery }
            | { unsettled: string; rereads?: number; retry?: () => Promise<Web2Snapshot>; recovery?: typeof installRecovery },
        ];
      }
    | { page: "failed"; message: string }
    | { page: "publisher-funding" }
    | {
        page: "approve";
        kind: "register" | "install" | "publish" | "activate";
        approve: () => Promise<Web2Snapshot>;
        expired?: boolean;
      }
    | { page: "publishing-gap" }
    | { page: "publishing-stopped"; kind: "expired" | "unavailable" }
    | { page: "cant-continue"; detail?: string }
    | { page: "live"; origin: string };
  const stage = (): Stage => {
    const v = view()!;
    const next = nextStage();
    if (installing()) return { page: "wait", kind: "installing" };
    if (checkingSent()) return { page: "wait", ...CHECKING_SENT };
    // While the server works on a step, show its wait and start nothing new.
    if (v.busy && next.page !== "live")
      return {
        page: "wait",
        kind:
          next.page === "wait"
            ? next.kind
            : v.activation?.pending
              ? "activating-activities"
              : v.publishing?.pending
                ? "activating"
                : "installing",
        line: next.page === "wait" ? next.line : undefined,
      };
    return next;
  };
  const nextStage = (): Stage => {
    const v = view()!;
    const publishing = v.publishing;
    if (v.enrollmentStep === "prepare" || (v.communityAddress && !v.selection))
      return {
        page: "wait",
        kind: "resuming",
        auto: ["resume", () => send("resume-prepare"), { unsettled: "Setup couldn’t finish preparing your community." }],
      };
    // Too little time is left to sign. At its end the approval is renewed once,
    // which is safe to ask for again: the registrar returns the same new one.
    if (v.approvalBlock) return { page: "cant-continue" };
    if (v.enrollmentStep === "approve" && v.approvalRenewal) {
      const { at, due } = v.approvalRenewal;
      const time = new Date(at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return {
        page: "wait",
        kind: "approval-renewal",
        line: reconnecting()
          ? "Reconnecting. Your setup is saved."
          : due ? undefined : `Leave this page open. Setup continues by itself at ${time}.`,
        auto: due
          ? [`approval-renew:${at}`, () => send("approval-renew"), { every: PUBLISHING_DELIVERY_POLL_MS }]
          : undefined,
      };
    }
    if (v.enrollmentStep === "approve")
      return {
        page: "approve",
        kind: "register",
        expired: v.approvalExpired,
        approve: async () => {
          const next = await submitApproval("authorize", { signature: await sign(v.challenge) }, snapshot()!);
          // A new approval starts the steps after it again.
          resetAttempts();
          return next;
        },
      };
    if (!v.installationAvailable)
      return { page: "cant-continue", detail: "Installation is unavailable on this server. Check setup on the server, then reload." };
    const registration = operations("registration")[0];
    // Installing registers at once, so neither starts unless the registrar is
    // known to be open. The page only reads state here, and goes on when it is.
    // Once there is a registration, installing again does not need the registrar.
    const registrarWait: Stage | undefined =
      registration || v.registrationService === "open"
        ? undefined
        : {
            page: "wait",
            kind: v.registrationService === "outdated" ? "registration-outdated" : "registration-closed",
            line: reconnecting() ? "Reconnecting. Your setup is saved." : undefined,
          };
    if (!registration && v.registrationRetryRequired && !installRunning())
      // A registration attempt ended without an acknowledgement and the host
      // is not seen running. Only read: registration status first (a recorded
      // registration settles it without the host), then the host. Never
      // install, redeem or re-apply here; once running is recorded, the
      // registration check below stops for Try again.
      return {
        page: "wait",
        kind: "registering",
        line: "Checking your registration.",
        auto: [
          "register-host",
          async () => {
            const status = await send("registration-status");
            if (status.view.enrollment?.operations.some((op) => op.kind === "registration")) return status;
            return api.send("installation-observe", {}, status);
          },
          { every: OBSERVE_MS, budget: INSTALL_STARTUP_BUDGET_MS, unsettled: "Your community is not running on this server." },
        ],
      };
    const installStage = (): Stage => {
      if (!v.installPlan)
        return { page: "wait", kind: "preparing", auto: ["install-prepare", () => send("installation-prepare")] };
      const install = async () => {
        const current = view()!;
        const installationSignature = current.installationApproved ? undefined : await sign(current.installationChallenge);
        setInstalling(true);
        try {
          return await submitApproval("install", {
            planId: current.installPlan!.planId,
            planDigest: current.installPlan!.planDigest,
            approved: true,
            ...(installationSignature === undefined ? {} : { installationSignature }),
          }, snapshot()!);
        } finally {
          setInstalling(false);
        }
      };
      // An approved install was sent and the host has not been seen running.
      // Only observe: installation-observe records what the host reports and
      // cannot apply, redeem, top up or restart.
      const observeInstall = () => send("installation-observe");
      // A host seen starting or unavailable was applied before: observe it
      // within the startup budget, then stop; Try again observes again.
      const state = v.observation?.state;
      if (state === "starting" || state === "unavailable")
        return {
          page: "wait",
          kind: "installing",
          auto: [
            "install-observe",
            observeInstall,
            {
              every: OBSERVE_MS,
              budget: INSTALL_STARTUP_BUDGET_MS,
              unsettled: "Install was not confirmed.",
              recovery: installRecovery,
            },
          ],
        };
      if (v.installationUnconfirmed) {
        // The host shows no start after an apply whose outcome is unknown.
        // Read once; only Try again sends the approved install again.
        return {
          page: "wait",
          kind: "installing",
          auto: ["install-check", observeInstall, { unsettled: "Install was not confirmed.", recovery: installRecovery }],
        };
      }
      if (v.installationApproved)
        return {
          page: "wait",
          kind: "installing",
          auto: ["install", install, { unsettled: "Install was not confirmed.", recovery: installRecovery }],
        };
      return registrarWait ?? { page: "approve", kind: "install", approve: install };
    };
    // Install before any registration attempt.
    if (!installRunning() && !registration && !v.registrationRetryRequired) return installStage();
    // Chain operations, by state. A dispatched one settles by observation
    // (read-only reconcile on a timer). An unsent one (planned or signed) or
    // a missing one needs its mutation, which the service resumes per
    // operation and which runs once per attempt. A reverted one is final.
    // The service funds each recipient with its own top-up operation, one
    // after another, so an interruption can leave some recipients without one.
    const topups = operations("topup");
    const unsent = (op: { state: string }) => op.state === "planned" || op.state === "signed";
    const publisherAddress = v.serverPublisher?.address ?? v.selection?.publisher ?? null;
    const revertedState = classifyRevertedOperations({
      operations: v.enrollment?.operations,
      controllerInitialWei: v.policy.controllerInitialWei,
      recipients: v.recipients,
      publisherAddress,
    });
    if (revertedState === "failed-registration")
      return { page: "failed", message: "The registration transaction reverted." };
    if (revertedState === "failed-topup")
      return { page: "failed", message: "The topup transaction reverted." };
    if (!registration && v.registrationRetryRequired)
      // A registration attempt ended without an acknowledgement. Read status
      // only; if nothing is recorded, stop. Only Try again resumes the
      // original authorized registration, and a reload reads status again.
      return {
        page: "wait",
        kind: "registering",
        line: "Checking your registration.",
        auto: [
          "register-status",
          () => send("registration-status"),
          { unsettled: "Registration was not confirmed.", rereads: STATUS_REREAD_BUDGET_MS, retry: () => sendChecked("redeem") },
        ],
      };
    if (!registration)
      // This reconcile may redeem the first registration (an effect).
      return registrarWait ?? {
        page: "wait",
        kind: "registering",
        auto: ["register", () => sendChecked("reconcile"), { unsettled: "Registration did not start." }],
      };
    if (unsent(registration))
      return {
        page: "wait",
        kind: "registering",
        auto: ["register-send", () => sendChecked("redeem"), { unsettled: "Registration was not sent." }],
      };
    if (!registrationConsumed())
      // Sent, and waiting for canonical inclusion. If it never arrives, Try again has
      // the service send the same transaction.
      return {
        page: "wait",
        kind: "registering",
        auto: [
          "register-confirm",
          () => send("reconcile"),
          {
            every: OBSERVE_MS,
            budget: ACTIVATION_SAFE_BLOCK_BUDGET_MS,
            unsettled: "Registration is still pending. Try again checks the network before resuming the same registration.",
            retry: async () => {
              // It may have settled while this tab was stopped. Only resume
              // the exact transaction the owner chose to retry.
              const status = await send("registration-status");
              const saved = status.view.enrollment?.operations.find((op) => op.kind === "registration");
              if (!saved || !registration.transactionHash || saved.transactionHash !== registration.transactionHash)
                throw Error("Registration changed.");
              if (saved.state !== "dispatched" || status.view.busy) return status;
              return api.send("redeem", {}, status);
            },
          },
        ],
      };
    // The original registration is included. A funded installation waits
    // for settlement by reading status, without requesting a transfer.
    if (v.fundingAvailable && v.recipients.length > 0 && fundingConfirmationPending(registration.receipt))
      return {
        page: "wait",
        kind: "registering",
        line: "Waiting for the network to confirm.",
        auto: ["funding-settlement", () => send("registration-status"), { every: OBSERVE_MS }],
      };
    if (v.fundingAvailable && (topups.length < v.recipients.length || topups.some(unsent)))
      return {
        page: "wait",
        kind: "registering",
        auto: ["topup", fund, { unsettled: "Network fees didn’t arrive." }],
      };
    if (topups.some((op) => op.state === "dispatched"))
      return { page: "wait", kind: "registering", auto: ["topup-confirm", () => send("reconcile"), { every: OBSERVE_MS }] };
    // Registration is recorded and nothing is pending, so the owner may leave.
    if (revertedState === "recoverable-publisher-topup" && !publishing?.authorized && !revertedTopupCleared()) {
      return { page: "publisher-funding" };
    }
    if (!publishing?.authorized) {
      if (!publishing && v.publishingDelivery === "refused") {
        return {
          page: "cant-continue",
          detail: v.publishingDeliveryRefusal
            ? `Publishing access was refused (${v.publishingDeliveryRefusal}). Check the setup log on this server.`
            : "Publishing access was refused. Check the setup log on this server.",
        };
      }
      const shown = review();
      if ((!publishing && v.publishingDelivery === "waiting") || shown === "not-started") return { page: "publishing-gap" };
      if (shown === "expired" || shown === "unavailable") return { page: "publishing-stopped", kind: shown };
      // This server has no publishing to turn on.
      const terms = publishingTerms(v);
      if (!publishing && !terms)
        return { page: "cant-continue", detail: "Publishing isn’t set up on this server. Reload after publishing is configured." };
      return { page: "approve", kind: "publish", approve: () => approvePublishing(v, terms!) };
    }
    // A community that comes back has its permission, but no site here yet.
    if (publishing.grantAttached && !publishing.attached && !installRunning()) return installStage();
    if (!publishing.attached) {
      if (!publishing.pending && !publishing.live)
        return { page: "approve", kind: "publish", expired: true, approve: () => send("publishing-attach") };
      const action = publishing.pending ? "publishing-reconcile" : "publishing-attach";
      return {
        page: "wait",
        kind: "activating",
        line: publishing.activationPending ? "Publishing access is saved. Waiting for your community to restart." : undefined,
        auto: [action, () => send(action)],
      };
    }
    if (!publishing.live) return { page: "approve", kind: "publish", expired: true, approve: () => send("publishing-attach") };
    if (!installRunning()) return installStage();
    const activation = v.activation;
    if (activation && !activation.live) {
      if (!activation.prepared || !activation.batch || !activation.requestDigest) {
        return {
          page: "wait",
          kind: "activating-activities",
          auto: ["activation-prepare", async () => {
            const next = await send("activation-prepare");
            setActivationLooked(true);
            return next;
          }],
        };
      }
      if (activation.transactionHash) {
        return {
          page: "wait",
          kind: "activating-activities",
          auto: [
            "activation-reconcile",
            () => send("activation-reconcile"),
            {
              every: ACTIVATION_OBSERVE_MS,
              budget: ACTIVATION_SAFE_BLOCK_BUDGET_MS,
              unsettled: "The network is still confirming activation.",
              unsettledCode: "web2_activation_safe_block_pending",
            },
          ],
        };
      }
      const returned = sent();
      if (returned && returned.requestDigest === activation.requestDigest)
        return {
          page: "wait",
          kind: "activating-activities",
          auto: [`activation-confirm:${returned.transactionHash}`, () => recordActivation(returned)],
        };
      if (!activationLooked()) {
        const unanswered = askedActivationUntil(activation.requestDigest, SENT_ACTIVATION_LOOK_MS) !== null;
        const askedDigest = activation.requestDigest;
        return {
          page: "wait",
          ...(unanswered ? CHECKING_SENT : { kind: "resuming" as const }),
          auto: [
            "activation-reconcile",
            async () => {
              const finished = unanswered ? await awaitSentActivation(askedDigest) : await finishSentActivation();
              if (finished) return finished;
              resetAttempts();
              setActivationLooked(true);
              return api.state();
            },
            {
              every: ACTIVATION_OBSERVE_MS,
              budget: ACTIVATION_SAFE_BLOCK_BUDGET_MS,
              unsettled: "The network is still confirming activation.",
              unsettledCode: "web2_activation_safe_block_pending",
            },
          ],
        };
      }
      const batch = activation.batch;
      const requestDigest = activation.requestDigest;
      return {
        page: "approve",
        kind: "activate",
        approve: async () => {
          let transactionHash: Hex;
          try {
            keepAskedActivation({ requestDigest });
            transactionHash = await executeActivationBatch(batch, requestDigest);
          } catch (unfinished) {
            let finished: Web2Snapshot | null;
            const closed = unfinished instanceof WalletError && unfinished.kind === "not-finished";
            if (!closed) keepAskedActivation(null);
            try {
              finished = closed
                ? await awaitSentActivation(requestDigest)
                : await finishSentActivation();
            } catch {
              // Not known yet. The page waits and looks again before it offers this.
              setActivationLooked(false);
              return api.state();
            }
            if (finished) return finished;
            throw unfinished;
          }
          const returned = { transactionHash, requestDigest };
          keepSent(returned);
          keepAskedActivation(null);
          try {
            return await recordActivation(returned);
          } catch (error) {
            // Another tab moved setup on. The page sends it again on fresh state.
            if ((error as { code?: string } | null)?.code === "web2_revision_changed") return api.state();
            throw error;
          }
        },
      };
    }
    return { page: "live", origin: v.selection!.origin };
  };
  const progress = (kind: WaitKind) => {
    const v = view()!;
    return waitProgress(kind, {
      observation: v.observation,
      operations: v.enrollment?.operations,
      fundedRecipients: v.fundingAvailable ? v.recipients.length : 0,
      activation: v.activation,
    });
  };
  const recoveringEffect = () => {
    if (!view()) return false;
    if (installing() || checkingSent()) return true;
    const next = nextStage();
    return next.page === "wait" && Boolean(next.auto && SETTLING_STEPS.has(next.auto[0]));
  };
  const speechNeedsRepair = () =>
    continuation() &&
    stage().page !== "live" &&
    !recoveringEffect() &&
    (view()?.approvalBlock === "web2_speech_check_required" ||
      (speechRequired() && (!speechKey.accepted() || speechKey.pending() !== null)) ||
      (speech() != null && speechKey.pending() !== null));
  // While setup waits for a service or a new approval, or offers an
  // approval that can still be withdrawn, only read state: on a timer, and at once when the tab is
  // shown again. One lost read keeps the page and tries again.
  const [sawPublishingGap, setSawPublishingGap] = createSignal(false);
  const [reconnecting, setReconnecting] = createSignal(false);
  const shownPage = () =>
    snapshot() && continuation() && !storageDetour() && !storageNeedsReturn() && !speechDetour() && !speechNeedsRepair()
      ? stage()
      : undefined;
  const serviceWait = createMemo(() => {
    // An approval that was not finished stays on offer.
    const f = failure();
    const page = f && f.kind !== "approval" ? undefined : shownPage();
    if (page?.page === "publishing-gap") return "publishing";
    if (page?.page === "live" && (view()?.postingWallet || view()?.postRoom || view()?.backupCopy)) return "posting-wallet";
    // Another tab can give these approvals. Approval 3 is prepared anew by its press.
    if (page?.page === "approve" && page.kind !== "publish") return "approval";
    if (page?.page === "wait" && page.kind === "approval-renewal" && !page.auto) return "approval";
    return page?.page === "wait" && (page.kind === "registration-closed" || page.kind === "registration-outdated")
      ? "registration" : undefined;
  });
  createEffect(serviceWait, (waiting) => {
    if (!waiting) return;
    if (waiting === "publishing") setSawPublishingGap(true);
    // A registration step that found the registrar closed runs again.
    else if (waiting === "registration") resetAttempts();
    setReconnecting(false);
    let latest = 0;
    let reading = false;
    const read = async () => {
      if (busy() || sessionOver()) return;
      const turn = ++latest;
      reading = true;
      try {
        const next = await api.state();
        if (turn !== latest || busy()) return;
        setReconnecting(false);
        setSnapshot(next);
      } catch (e) {
        if (turn !== latest || busy()) return;
        if (isWeb2SessionEnded(e)) setFailure({ kind: "session-ended" });
        else setReconnecting(true);
      } finally {
        if (turn === latest) reading = false;
      }
    };
    const timer = window.setInterval(() => {
      if (!reading) void read();
    }, waiting === "posting-wallet" ? POSTING_WALLET_POLL_MS :
      waiting === "approval" ? PUBLISHING_DELIVERY_POLL_MS :
      waiting === "publishing" ? PUBLISHING_GAP_POLL_MS : OPERATOR_STEP_POLL_MS);
    // A read from before the computer slept may never answer, so do not wait for it.
    const onVisible = () => {
      if (document.visibilityState === "visible") void read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      latest += 1;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  });
  // The tab title changes only when publishing became ready on this page, and
  // changes back once approval 3 is done.
  const publishingBecameReady = createMemo(() => {
    const f = failure();
    if (!sawPublishingGap() || (f && f.kind !== "approval")) return false;
    const page = shownPage();
    return view()?.publishingDelivery === "ready" && page?.page === "approve" && page.kind === "publish";
  });
  createEffect(publishingBecameReady, (ready) => {
    if (!ready) return;
    const title = document.title;
    document.title = "Ready for approval 3";
    return () => {
      document.title = title;
    };
  });
  // Steps that need no decision run once per stage. Try again forgets the
  // attempt so the stage can run again.
  createEffect(
    () => {
      if (shownRecheck() || !snapshot() || !continuation() || storageDetour() || speechDetour() || speechNeedsRepair() || busy() || failure()) return undefined;
      const s = stage();
      return s.page === "wait" ? s.auto : undefined;
    },
    (auto) => {
      if (!auto) return;
      const [key, run, then] = auto;
      // A read-only observation, including its first run, rides out a bounded
      // run of temporary (503) failures; mutations never do.
      const observe = Boolean(then && "every" in then);
      const temporary = (e: unknown) => {
        const decision = classifyObserveFailure({
          key,
          error: e,
          temporaryCount: temporaryFailures.get(key) ?? 0,
          temporaryLimit: OBSERVE_TEMPORARY_LIMIT,
        });
        temporaryFailures.set(key, decision.nextTemporaryCount);
        return decision.tolerate;
      };
      // Another client moved first: the runner refused this step on its
      // revision check before any effect. Re-read state. A new stage runs at
      // once; if the page still asks for this step, it runs again only on the
      // observation cadence and, when bounded, within the same deadline.
      const conflict = (e: unknown) => {
        if ((e as { code?: string })?.code !== "web2_revision_changed") return false;
        conflicted.set(key, (conflicted.get(key) ?? 0) + 1);
        return true;
      };
      const rereads = then && "rereads" in then ? then.rereads : undefined;
      const askAgain = (e: unknown) => {
        if (rereads === undefined || !isTemporaryReadFailure(e)) return false;
        const since = rereadSince.get(key) ?? Date.now();
        if (Date.now() - since >= rereads) return false;
        rereadSince.set(key, since);
        return true;
      };
      const settle = (e: unknown) => conflict(e) || askAgain(e) || (observe && temporary(e));
      const recovery = then?.recovery;
      const attempt = () =>
        void perform(run, {
          recovery,
          transient: settle,
        }).then((ok) => {
          if (!ok) return;
          temporaryFailures.delete(key);
          rereadSince.delete(key);
          conflicted.delete(key);
        });
      // Asks for this step again after the cadence. After a refusal the page
      // waits a little longer and reads state just before it sends: the other
      // client's next round would make a revision read before the wait stale.
      const later = (delay: number) => {
        if (conflicted.has(key) && reread.has(key)) {
          // The other client is mid-step. State is polled until it is done.
          if (view()?.busy) return;
          reread.delete(key);
          attempt();
          return;
        }
        const timer = conflicted.has(key)
          ? window.setTimeout(() => {
              reread.add(key);
              void perform(() => api.state(), { readOnly: true, transient: () => true });
            }, delay + Math.random() * CONFLICT_SPREAD_MS)
          : window.setTimeout(attempt, delay);
        return () => window.clearTimeout(timer);
      };
      // A bounded step's deadline runs from when this page entered it.
      if (then && "every" in then && then.budget !== undefined && !observedSince.has(key))
        observedSince.set(key, Date.now());
      if (!attempted.has(key)) {
        attempted.add(key);
        attempt();
        return;
      }
      if (!then || !("every" in then)) {
        const refused = conflicted.get(key);
        if (refused) {
          // A one-shot step refused before any effect: ask again on the
          // cadence, and stop if another client keeps moving first.
          if (refused > OBSERVE_TEMPORARY_LIMIT) {
            const message = "Setup is continuing in another tab.";
            setFailure({ kind: "stopped", message, detail: message, recovery });
            return;
          }
          return later(OBSERVE_MS);
        }
        if (rereadSince.has(key)) return later(OBSERVE_MS);
        if (then) {
          setFailure({ kind: "stopped", message: then.unsettled, detail: then.unsettled, retry: then.retry, recovery });
          return;
        }
        // The page still needs this step: ask again a few times, then offer
        // Try again. While the server works, state is polled instead.
        if (view()?.busy) return;
        const times = repeated.get(key) ?? 0;
        if (times >= OBSERVE_TEMPORARY_LIMIT) {
          const message = "This step didn’t finish.";
          setFailure({ kind: "stopped", message, detail: message });
          return;
        }
        repeated.set(key, times + 1);
        return later(OBSERVE_MS);
      }
      // A bounded observation stops setup once its budget has passed.
      if (then.budget !== undefined) {
        if (Date.now() - observedSince.get(key)! >= then.budget) {
          const message = then.unsettled ?? "Setup did not finish.";
          setFailure({ kind: "stopped", message, detail: message, code: then.unsettledCode, retry: then.retry, recovery });
          return;
        }
      }
      // Each new snapshot re-arms the observation; leaving the wait cancels it.
      return later(then.every);
    },
  );
  async function retrySavedInstall(): Promise<Web2Snapshot> {
    const fresh = await api.state();
    setSnapshot(fresh);
    if (fresh.view.busy || savedInstallResolved()) return fresh;
    if (!isRecoverableSavedInstallView(fresh.view)) return fresh;
    // Observe the host read-only once first: if it is already running or
    // starting, settle or keep observing without issuing a second apply.
    const checked = await api.send("installation-observe", {}, fresh);
    if (checked.view.observation?.state === "running" || checked.view.observation?.state === "starting") {
      return checked;
    }
    const plan = checked.view.installPlan ?? fresh.view.installPlan!;
    setInstalling(true);
    try {
      return await api.send(
        "install",
        {
          planId: plan.planId,
          planDigest: plan.planDigest,
          approved: true,
        },
        checked,
      );
    } finally {
      setInstalling(false);
    }
  }
  function resetAttempts() {
    attempted.clear();
    temporaryFailures.clear();
    rereadSince.clear();
    observedSince.clear();
    conflicted.clear();
    repeated.clear();
    reread.clear();
  }
  function tryAgain() {
    const currentFailure = failure();
    const stopped = currentFailure?.kind === "stopped" ? currentFailure : undefined;
    resetAttempts();
    setFailure(null);
    // What stopped setup can have been an approval that was sent.
    setActivationLooked(false);
    if (stopped?.recovery?.action === "install") {
      void perform(retrySavedInstall, { recovery: installRecovery });
      return;
    }
    if (stopped?.recovery?.action === "storage-save") {
      stopped.recovery.retry();
      return;
    }
    if (stopped?.retry) {
      void perform(stopped.retry);
      return;
    }
    const lost = stopped?.recovery?.action === "storage-reconcile" ? stopped.recovery.requestId : pending();
    void perform(() => api.state(), { readOnly: true }).then((ok) => {
      if (ok && lost) void reconcileStorage(lost);
    });
  }

  const [revertedTopupCleared, setRevertedTopupCleared] = createSignal(false);
  const formatTestEth = (weiText: string): string => {
    const wei = BigInt(weiText);
    const whole = wei / 10n ** 18n;
    const frac = (wei % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
    return `${whole}${frac ? "." + frac : ""} test ETH`;
  };
  const publisherFundingHelp = (v: Web2WizardView | undefined): FundingHelp | undefined => {
    if (!v) return undefined;
    const shortfall = v.publisherFundingShortfall;
    const address = shortfall?.address ?? v.serverPublisher?.address ?? v.selection?.publisher;
    if (!address) return undefined;
    const chainId = shortfall?.chainId ?? v.policy.chainId;
    const testnet = chainId === 6343;
    return {
      address,
      network: testnet ? "MegaETH testnet" : chainId ? `Chain ${chainId}` : "Testnet",
      ...(testnet ? { faucetUrl: "https://testnet.megaeth.com" } : {}),
      ...(shortfall ? { needed: formatTestEth(shortfall.minimumWei), balance: formatTestEth(shortfall.balanceWei) } : {}),
    };
  };
  function recheckPublisherFunding() {
    setFailure(null);
    void perform(async () => {
      const next = await send("publisher-balance-check");
      setRevertedTopupCleared(true);
      return next;
    });
  }
  const [recheckError, setRecheckError] = createSignal<string>();
  function approveServer() {
    const current = view(), challenge = current?.primaryRecheck?.challenge;
    if (!challenge || !current?.selection || busy() || current.busy) return;
    if (signingPreflight() !== "ready" || signingPreflightOrigin() !== current.signingOrigin) {
      void checkSigningPreflight();
      return;
    }
    setRecheckError(undefined);
    void perform(async () => {
      const message = challenge.message;
      if (current.selection!.origin !== message.origin || current.selection!.communityId !== message.communityId ||
          current.selection!.installationId !== message.installationId ||
          message.origin !== "https://" + current.primaryChoice?.hostname) throw Error("web2_revision_changed");
      const controllerSignature = await sign(challenge);
      return send("primary-recheck", { nonce: message.nonce, controllerSignature });
    }, {
      // A dropped POST may already be on disk. Read before offering any retry.
      transient: (error) => {
        setRecheckError(error instanceof WalletError && error.kind === "wrong-wallet"
          ? "Use the wallet that controls this community."
          : "Approval didn’t finish. Try again.");
        return true;
      },
    });
  }

  const approvalRows = (kind: "register" | "install" | "publish" | "activate") => {
    const v = view()!;
    if (kind === "publish") {
      return [
        { label: "Owner", value: v.publishing?.authorization?.ownerWallet ?? v.selection!.controller },
        { label: "Publisher", value: "This server" },
      ];
    }
    const rows = [
      { label: "Community", value: v.selection!.name },
      ...(v.communityAddress
        ? [
            { label: v.communityAddress.kind === "hns" ? "Verified Handshake TLD" : "Verified ENS name", value: v.communityAddress.name },
            { label: "Sign-in and posting", value: v.selection!.origin },
          ]
        : [{ label: "Address", value: new URL(v.selection!.origin).host }]),
      ...(v.selection!.memberOrigins ?? []).map(value => ({
        label: "Allow member sign-in and trust code served by this site", value,
      })),
    ];
    const f = failure();
    if (kind === "register") {
      if (v.comments !== undefined) rows.push(isArabic()
        ? { label: "التصويت والتعليقات", value: v.comments ? "مفعّلة" : "غير مفعّلة، ولا يمكن إضافتها لاحقًا" }
        : { label: "Votes and comments", value: v.comments ? "On" : "Off, can’t be added later" });
      rows.push({ label: "Connected wallet", value: v.selection!.controller });
    } else if (f?.kind === "approval" && f.error === "wrong-wallet")
      rows.push({ label: "Wallet", value: v.selection!.controller.replace(/^(0x.{4}).*(.{4})$/, "$1…$2") });
    return kind === "install" ? [...rows, { label: "Server", value: "This server" }] : rows;
  };

  return (
    <SessionFrame ended={failure()?.kind === "session-ended"} remainingSeconds={sessionRemaining()}>
      <SetupNav value={nav}>
        <Show when={!view()?.primaryRecheck && view()?.primaryApproval}>{reason => (
          <p role="status" class="mx-auto max-w-lg p-4 text-center">
            {reason() !== "hns_primary_approval_unreadable" && "The site is closed. "}{{
              hns_primary_approval_missing: "Waiting for the registrar to approve this Handshake address.",
              hns_primary_approval_mismatch: "The approval belongs to another site, server, address or certificate key.",
              hns_primary_approval_damaged: "The registrar approval could not be verified or saved.",
              hns_primary_approval_unreadable: "Could not read the approval. Trying again.",
              hns_primary_approval_older: "A newer registrar approval is required.",
            }[reason()]}
          </p>
        )}</Show>
        <Show when={view()?.primaryDeliveryFailed}>
          <p role="status">The latest approval was refused. The saved approval is still valid.</p>
        </Show>
        <Switch fallback={<WaitPage kind="resuming" />}>
          <Match when={failure()?.kind === "connection-lost"}>
            <StatusPage kind="connection-lost" onAction={() => window.location.reload()} />
          </Match>
          <Match when={failure()?.kind === "session-ended"}>
            <StatusPage kind="session-ended" onAction={() => window.location.reload()} />
          </Match>
          <Match when={!snapshot()}>
            <WaitPage kind="resuming" />
          </Match>
          <Match when={shownRecheck()}>
            {request => (
              <PrimaryRecheckPage
                hostname={view()!.primaryChoice!.hostname}
                ipv4={request().ipv4}
                phones={request().phones}
                state={request().state}
                disabled={busy() || view()?.busy || signingPreflight() === "idle" ||
                  signingPreflight() === "checking" || signingPreflight() === "missing"}
                error={request().challenge ? signingPreflight() === "unavailable" || signingPreflight() === "missing"
                  ? "Signing is unavailable. Check the signing window and try again." : recheckError() : undefined}
                onApprove={request().challenge ? approveServer : undefined}
                onSettings={isLive() ? () => setSettingsOpen(true) : undefined}
              />
            )}
          </Match>
          <Match when={view()?.primaryDraftStage === "saved" && !failure()}>
            <section class="mx-auto max-w-lg p-4 text-center">
              <p role="status">{communityName()} at {view()?.primaryChoice?.hostname} is saved locally and waiting for review.</p>
              <button type="button" class="mt-4 underline" disabled={busy() || view()?.busy}
                onClick={() => void backFromRegister()}>Clear and edit</button>
            </section>
          </Match>
          <Match when={!view()?.primaryDraftStage && media() === null && (!continuation() || storageDetour())}>
            <StatusPage kind="cant-continue" detail="Storage is unavailable on this server. Check setup on the server, then reload." />
          </Match>
          <Match when={!view()?.primaryDraftStage && speechRequired() && speech() === null && (!continuation() || speechDetour())}>
            <StatusPage kind="cant-continue" detail="Speech is unavailable on this server. Check setup on the server, then reload." />
          </Match>
          <Match when={failure()?.kind === "stopped"}>
            {(() => {
              const f = () => failure() as Extract<Failure, { kind: "stopped" }>;
              const secondaryAction = () => {
                const current = f();
                const code = current.code;
                if (code === "web2_sign_in_origin_unsupported") {
                  // After a reload there may be only a DNS proof left. Back is navigation only.
                  if (continuation() || view()?.phase !== "empty" || busy() || view()?.busy ||
                      !dnsVerified() || dns()?.serverHostname !== null) return undefined;
                  return { label: "Back", onClick: () => go("addresses") };
                }
                if (media() === null) return undefined;
                if (!current.storageAction && (!continuation() || !code || !STORAGE_STOPPED_CODES.has(code))) return undefined;
                return {
                  label: "Change storage key",
                  onClick: () => {
                    if (busy() || view()?.busy) return;
                    clearPendingRequest();
                    setPending(null);
                    resetAttempts();
                    if (continuation()) openStorageDetour();
                    else {
                      setToken("");
                      setStorageError(undefined);
                      go("storage");
                    }
                    setFailure(null);
                  },
                };
              };
              const fundingHelp = (): FundingHelp | undefined => {
                const v = view();
                const current = f();
                const shortfall = v?.publisherFundingShortfall;
                const topupStopped =
                  current.message === "Network fees didn’t arrive." ||
                  (Boolean(v?.fundingAvailable) &&
                    registrationConsumed() &&
                    (current.code === "hosted_request_refused" ||
                      current.code === "hosted_acknowledgement_unknown" ||
                      current.code === "hosted_status_unavailable" ||
                      current.code === "funder_disabled" ||
                      current.code === "funding_unavailable"));
                if (current.code !== "insufficient_publisher_balance" && !shortfall && !topupStopped)
                  return undefined;
                return publisherFundingHelp(v);
              };
              return (
                <div data-reason={f().message}>
                  <StatusPage code={f().code} detail={f().detail} fundingHelp={fundingHelp()} kind="stopped" onAction={tryAgain} secondaryAction={secondaryAction()} />
                </div>
              );
            })()}
          </Match>
          <Match when={storageLeft()}>
            {(files) => <StorageLeftPage files={files()} onContinue={() => setStorageLeft(undefined)} />}
          </Match>
          <Match when={view()?.approvalBlock === "web2_signed_home_required"}>
            <StatusPage kind="stopped" code="web2_signed_home_required" detail="This server doesn’t match its signed installation. Check the setup log on this server." onAction={tryAgain} />
          </Match>
          <Match when={!continuation() || storageDetour() || storageNeedsReturn() || speechDetour() || speechNeedsRepair() || view()?.approvalBlock === "web2_storage_check_required"}>
            <Switch>
              <Match when={storageDetour() || (storageNeedsReturn() && !speechDetour()) || view()?.approvalBlock === "web2_storage_check_required" || (!speechDetour() && !speechNeedsRepair() && activeScreen() === "storage")}>
                <StoragePage
                  bucket={storageExpectedBucket()}
                  busy={busy() || Boolean(view()?.busy)}
                  error={storagePageError()}
                  media={media()}
                  onBack={storageNeedsReturn() || view()?.approvalBlock === "web2_storage_check_required" ? undefined : () => {
                    if (storageDetour()) {
                      setToken("");
                      setStorageError(undefined);
                      setStorageDetour(false);
                    } else {
                      go("name");
                    }
                  }}
                  onContinue={() => void saveStorage()}
                  onOldStorageGone={media()?.state === "saved" ? undefined : () => void saveStorage(true)}
                  onInput={(value) => {
                    setToken(value);
                    setStorageError(undefined);
                  }}
                  replacing={media()?.state === "saved"}
                  returning={media()?.state === "empty" && Boolean(media()?.returning)}
                  value={token()}
                />
              </Match>
              <Match when={speechDetour() || speechNeedsRepair() || activeScreen() === "speech"}>
                <SpeechPage
                  busy={speechBusy()}
                  confirming={recoveringSpeechSave() || speechKey.confirming()}
                  checkFirst={speechKey.checkFirst()}
                  error={recoveringSpeechSave() ? "unconfirmed" : speechKey.error()}
                  onBack={
                    speechNeedsRepair()
                      ? undefined
                      : () => {
                          speechKey.clear();
                          if (speechDetour()) setSpeechDetour(false);
                          else go("addresses");
                        }
                  }
                  onCheckSaved={
                    speech()?.state === "saved" && !speechKey.pending()
                      ? () => void speechKey.checkSaved()
                      : undefined
                  }
                  onContinue={() => void speechKey.save()}
                  onInput={speechKey.input}
                  value={speechKey.value()}
                />
              </Match>
              <Match when={activeScreen() === "name"}>
                <CommunityNameStep
                  saved={view()?.identity}
                  previousName={communityName()}
                  busy={busy() || Boolean(view()?.busy)}
                  onSave={async (identity) => {
                    if (await perform(() => send("identity-save", { ...identity })) && !view()?.primaryDraftStage)
                      go("storage");
                  }}
                />
              </Match>
              <Match when={activeScreen() === "addresses" && supportedNames().length > 0}>
                <CommunityDomainsPage
                  kinds={supportedNames()}
                  dns={Boolean(dns())}
                  verifiedDomain={dnsVerified() ? hostname() : undefined}
                  domainStatus={pointsAway()}
                  draft={supportedDraft()}
                  busy={busy() || Boolean(view()?.busy)}
                  notice={addressError()}
                  removeDomain={() => void removeDomain()}
                  add={chooseDomain}
                  back={() => nav.open("storage")}
                  next={() => void leaveAddresses()}
                />
              </Match>
              <Match when={editingKind()}>
                {(kind) => (
                  <AddCommunityAddressPage
                    kind={kind()}
                    initial={supportedDraft()?.kind === kind() ? supportedDraft()?.name : undefined}
                    back={() => go("addresses")}
                    save={(address) => {
                      setAddressDraft(address);
                      go("addresses");
                    }}
                  />
                )}
              </Match>
              <Match when={activeScreen() === "addresses" && !dns()}>
                <StatusPage kind="cant-continue" detail="Domain checks are unavailable on this server. Check setup on the server, then reload." />
              </Match>
              <Match when={activeScreen() === "addresses" || (activeScreen() === "handshake-records" && !handshake())}>
                <AddressesPage
                  domain={dnsVerified() ? hostname() : undefined}
                  domainStatus={pointsAway()}
                  handshakeName={view()?.primaryChoice?.hostname ?? handshake()?.hostname}
                  handshakeStatus={handshakeStatus()}
                  onOpenHandshake={handshake() ? () => go("handshake-records") : undefined}
                  onAdd={() => go(dns()?.selection ? "records" : "add-domain")}
                  onEdit={() => go(pointsAway() ? "records" : "add-domain")}
                  onBack={() => nav.open("storage")}
                  onContinue={() => void leaveAddresses()}
                />
              </Match>
              <Match when={activeScreen() === "handshake-records" && handshake()}>
                {(name) => (
                  <ConnectHandshakePage
                    checkFailed={handshakeCheckFailed()}
                    checking={busy()}
                    kind="hostname"
                    name={name().hostname}
                    onBack={() => go("addresses")}
                    onCheck={name().checkAvailable ? () => void checkHandshake() : undefined}
                    onContinue={() => go("addresses")}
                    records={handshakeConnectRecords()}
                    unconfirmed={handshake()?.check?.state === "unconfirmed"}
                  />
                )}
              </Match>
              <Match when={activeScreen() === "add-domain"}>
                <AddDomainPage
                  busy={busy()}
                  error={domainError()}
                  serverHostname={dns()?.serverHostname ?? undefined}
                  onBack={() => go("addresses")}
                  onContinue={() => void selectDomain()}
                  onInput={(value) => {
                    setDomainDraft(value);
                    setDomainError(undefined);
                  }}
                  value={domainDraft()}
                />
              </Match>
              <Match when={activeScreen() === "records"}>
                <ConnectDomainPage
                  checking={busy()}
                  domain={hostname()}
                  checkFailed={dnsCheckFailed()}
                  onBack={() => go("add-domain")}
                  onCheck={() => void checkDomain()}
                  onContinue={pointsAway() ? () => go("addresses") : undefined}
                  records={records()}
                />
              </Match>
              <Match when={activeScreen() === "wallet"}>
                <Switch>
                  <Match when={!view()!.serverPublisher}>
                    <StatusPage kind="cant-continue" detail="Publishing is unavailable on this server. Check setup on the server, then reload." />
                  </Match>
                  <Match when={networkWaiting()}>
                    <SetupShell step="approve">
                      <SetupHeading
                        line="This wallet controls your community."
                        onBack={() => go(beforeWallet())}
                        title="Connect your wallet"
                      />
                      <div class="flex flex-col items-center gap-4 py-8" role="status">
                        <Spinner class="size-14 text-primary" decorative />
                        <p class="text-base leading-6 text-muted-foreground">
                          Waiting for network confirmation…
                        </p>
                      </div>
                    </SetupShell>
                  </Match>
                  <Match when={refusedWallet()}>
                    {(connected) => (
                      <DifferentWalletPage
                        busy={busy() || Boolean(view()?.busy)}
                        connected={connected()}
                        required={view()!.requiredController}
                        onBack={() => go(beforeWallet())}
                        onUseAnother={() => void connectAndPrepare(true)}
                      />
                    )}
                  </Match>
                  <Match when={true}>
                    <ConnectWalletPage
                      connecting={busy() || Boolean(view()?.busy)}
                      address={supportedDraft() && entrance(supportedDraft()!)}
                      addressError={addressError()}
                      error={connectError()}
                      preflight={
                        signingPreflight() === "ready" && signingPreflightOrigin() !== (view()?.signingOrigin ?? null)
                          ? "checking"
                          : signingPreflight()
                      }
                      onBack={() => go(beforeWallet())}
                      onConnect={() => void connectAndPrepare()}
                      onRetryPreflight={() => void checkSigningPreflight()}
                    />
                  </Match>
                </Switch>
              </Match>
            </Switch>
          </Match>
          <Match when={stage().page === "approve" && (stage() as Extract<Stage, { page: "approve" }>)}>
            {(s) => {
              const error = () =>
                failure()?.kind === "approval"
                  ? (failure() as { error: ApprovalError }).error
                  : s().expired
                    ? "expired"
                    : undefined;
              const approve = () => {
                setFailure(null);
                const approval = s();
                void perform(approval.approve, {
                  recovery: approval.kind === "install" ? installRecovery : undefined,
                });
              };
              const total = () => (view()?.activation ? 4 : 3);
              const useAnother = () => (view()?.walletChangeAvailable ? () => void useAnotherWallet() : undefined);
              const differs = () => {
                const required = view()?.requiredController;
                return Boolean(required && view()?.selection && view()!.selection!.controller !== required);
              };
              return (
                <Show
                  when={s().kind === "register"}
                  fallback={
                    <ApprovalPage
                      approving={busy()}
                      error={error()}
                      kind={s().kind}
                      terms={s().kind === "publish" ? shownTerms() : s().kind === "activate" ? activationTerms(view()!) : undefined}
                      onApprove={approve}
                      rows={approvalRows(s().kind)}
                      total={total()}
                    />
                  }
                >
                  <Show
                    when={!differs()}
                    fallback={
                      <DifferentWalletPage
                        busy={busy()}
                        connected={view()!.selection!.controller}
                        required={view()!.requiredController}
                        error={failure() ? error() : undefined}
                        onUseAnother={useAnother()}
                      />
                    }
                  >
                    <RegisterApprovalPage
                      busy={busy()}
                      error={error()}
                      onApprove={approve}
                      onBack={view()?.walletChangeAvailable ? () => void backFromRegister() : undefined}
                      onUseAnother={useAnother()}
                      rows={approvalRows("register")}
                      total={total()}
                    />
                  </Show>
                </Show>
              );
            }}
          </Match>
          <Match when={stage().page === "publishing-stopped" && (stage() as Extract<Stage, { page: "publishing-stopped" }>)}>
            {(s) => (
              <StatusPage
                kind={s().kind === "expired" ? "publishing-expired" : "publishing-unavailable"}
                onAction={() => void perform(() => api.state(), { readOnly: true })}
              />
            )}
          </Match>
          <Match when={stage().page === "publishing-gap"}>
            <PublishingWaitPage
              reconnecting={reconnecting()}
              startsAt={review() === "not-started"
                ? view()?.publishing?.authorization.validFrom ?? view()?.publishingTerms?.validFrom
                : undefined}
            />
          </Match>
          <Match when={stage().page === "wait" && (stage() as Extract<Stage, { page: "wait" }>)}>
            {(s) => <WaitPage kind={s().kind} line={s().line} progress={progress(s().kind)} />}
          </Match>
          <Match when={stage().page === "publisher-funding"}>
            <div data-reason="The initial network fee transfer reverted.">
              <StatusPage
                code="insufficient_publisher_balance"
                detail="The initial network fee transfer failed. Fund the posting wallet below, then check the balance to continue."
                fundingHelp={publisherFundingHelp(view())}
                kind="stopped"
                onAction={recheckPublisherFunding}
              />
            </div>
          </Match>
          <Match when={stage().page === "failed" && (stage() as Extract<Stage, { page: "failed" }>)}>
            {(s) => (
              <div data-reason={s().message}>
                <StatusPage kind="transaction-failed" />
              </div>
            )}
          </Match>
          <Match when={stage().page === "cant-continue" && (stage() as Extract<Stage, { page: "cant-continue" }>)}>
            {(s) => <StatusPage kind="cant-continue" detail={s().detail} />}
          </Match>
          <Match when={stage().page === "live" && (stage() as Extract<Stage, { page: "live" }>)}>
            {(s) => (
              <Switch
                fallback={
                  <Show
                    when={settingsShown()}
                    fallback={
                      <Show when={!waitingForMembers()} fallback={
                        <PrimaryOpeningPage awaitingApproval={Boolean(view()?.primaryApproval)} onSettings={() => setSettingsOpen(true)} />
                      }>
                        <StatusPage
                          domain={new URL(s().origin).host}
                          href={s().origin}
                          kind="check-site"
                          onSettings={() => setSettingsOpen(true)}
                        />
                      </Show>
                    }
                  >
                    <SettingsPage onBack={closeSettings}>
                      <Show when={handshake() || view()?.ensMirror || view()?.ensMirrorDown}>
                        <SettingsGroup label="Addresses">
                          <Show when={handshake()}>
                            {(name) => (
                              <SettingsRow
                                kind="Handshake"
                                name={name().hostname}
                                onOpen={() => setHandshakeOpen(true)}
                                value={handshakeValue(name())}
                              />
                            )}
                          </Show>
                          <Show when={view()?.ensMirror && !ensPage()}>
                            <p class="px-4 py-3 text-sm leading-5 text-muted-foreground">No ENS name.</p>
                          </Show>
                          <Show when={view()?.ensMirrorDown}>
                            <p class="px-4 py-3 text-sm leading-5 text-muted-foreground">{ENS_BLOCKED["not-set-up"]}</p>
                          </Show>
                          <Show when={ensPage()}>
                            {(ens) => <SettingsRow kind="ENS" name={ens().name} onOpen={openEns} value={ensValue(ens())} />}
                          </Show>
                        </SettingsGroup>
                      </Show>
                      <Show when={speech() || media() || telegram()}>
                        <SettingsGroup label="Connections">
                          <Show when={speech()}>
                            {(key) => (
                              <SettingsRow
                                name="ElevenLabs"
                                onOpen={speechKey.replace}
                                value={speechValue(key().state, speechKey.accepted(), key().refusedAt !== undefined, isArabic())}
                              />
                            )}
                          </Show>
                          <Show when={media()}>
                            {(storage) => (
                              <SettingsRow
                                name="Storage"
                                onOpen={() => setSettingsDetail("storage")}
                                value={storageValue(storage())}
                              />
                            )}
                          </Show>
                          <Show when={telegram()}>
                            {(tg) => (
                              <SettingsRow
                                name="Telegram"
                                onOpen={() => {
                                  setTelegramToken("");
                                  setTelegramError(undefined);
                                  setTelegramChanged(false);
                                  setTelegramReplacing(false);
                                  setTelegramScreen(tg().state === "connected" || tg().state === "disconnecting" ? "bot" : "connect");
                                }}
                                value={telegramValue(tg())}
                              />
                            )}
                          </Show>
                        </SettingsGroup>
                      </Show>
                      <Show when={view()?.postingWallet || view()?.postRoom || view()?.backupCopy}>
                        <SettingsGroup label="Server">
                          <Show when={view()?.postingWallet}>
                            {(paying) => (
                              <SettingsRow name="Posting wallet" onOpen={() => setSettingsDetail("wallet")} value={walletValue(paying())} />
                            )}
                          </Show>
                          <Show when={view()?.postRoom}>
                            {(room) => (
                              <SettingsRow name="Room for new posts" onOpen={() => setSettingsDetail("room")} value={roomValue(room())} />
                            )}
                          </Show>
                          <Show when={view()?.backupCopy}>
                            {(copy) => (
                              <SettingsRow name="Backup copy" onOpen={() => setSettingsDetail("backup")} value={backupCopyValue(copy())} />
                            )}
                          </Show>
                        </SettingsGroup>
                      </Show>
                    </SettingsPage>
                  </Show>
                }
              >
                <Match when={settingsDetail() === "storage" && media()}>
                  {(storage) => (
                    <StorageStatusPage
                      busy={busy() || Boolean(view()?.busy)}
                      checking={checkingStorage()}
                      error={storageCheckError()}
                      media={storage()}
                      onBack={leaveDetail}
                      onCheck={() => void checkLiveStorage()}
                      onReplace={openStorageDetour}
                      reason={storageCheckReason()}
                    />
                  )}
                </Match>
                <Match when={settingsDetail() === "wallet" && view()?.postingWallet}>
                  {(paying) => <PostingWalletPage onBack={leaveDetail} wallet={paying()} />}
                </Match>
                <Match when={settingsDetail() === "room" && view()?.postRoom}>
                  {(room) => <PostRoomPage onBack={leaveDetail} room={room()} />}
                </Match>
                <Match when={settingsDetail() === "backup" && view()?.backupCopy}>
                  {(copy) => <BackupCopyPage onBack={leaveDetail} copy={copy()} />}
                </Match>
                <Match when={handshakeOpen() && handshake()}>
                  {(name) => (
                    <HandshakePage
                      onBack={() => setHandshakeOpen(false)}
                      records={name().records}
                    />
                  )}
                </Match>
                <Match when={ensMirrorOpen() && ensPage()}>
                  {(ens) => (
                    <EnsPage
                      blocked={ensRefused() ?? ens().blocked}
                      check={ensCheckShown()}
                      targetIssue={view()?.ensMirror?.targetIssue}
                      checking={ensLooking() && ensSeen() !== "missing"}
                      content={ens().content}
                      name={ens().name}
                      onBack={() => setEnsMirrorOpen(false)}
                      onCheck={checkEns}
                      onCheckPublish={() => void checkEnsPublish()}
                      onConnectStorage={openStorageDetour}
                      onRefresh={() => {
                        setEnsRefused(undefined);
                        void ensMirrorAct("ens-refresh", {});
                      }}
                      onPublish={ens().publishInput ? () => void publishEns() : undefined}
                      publish={ensPublish()}
                      renewal={ens().renewal}
                      renewalFix={ens().renewalFix}
                      waiting={ensLooking() && ensSeen() === "missing"}
                    />
                  )}
                </Match>
                <Match when={speechKey.open()}>
                  <SpeechPage
                    busy={speechBusy()}
                    confirming={recoveringSpeechSave() || speechKey.confirming()}
                    checkFirst={speechKey.checkFirst()}
                    error={recoveringSpeechSave() ? "unconfirmed" : speechKey.error()}
                    onBack={() => {
                      speechKey.leave();
                      setSettingsOpen(true);
                    }}
                    onCheckSaved={
                      speech()?.state === "saved" && !speechKey.pending()
                        ? () => void speechKey.checkSaved()
                        : undefined
                    }
                    onContinue={() => void speechKey.save()}
                    onInput={speechKey.input}
                    replacing
                    value={speechKey.value()}
                  />
                </Match>
                <Match when={activeTelegramScreen() === "connect"}>
                  <ConnectTelegramPage
                    community={view()?.selection ?? undefined}
                    busy={telegramBusy()}
                    confirming={confirmsTelegramSave(telegramSave())}
                    error={telegramShownError(telegramSave())}
                    onBack={
                      telegramStep()
                        ? undefined
                        : () => {
                            const replacing = telegramReplacing() && telegram()?.state === "connected";
                            leaveTelegram();
                            setSettingsOpen(true);
                            setTelegramReplacing(false);
                            if (replacing) setTelegramScreen("bot");
                          }
                    }
                    onContinue={() => void saveTelegram()}
                    onTakeOver={() => void saveTelegram(true)}
                    onInput={(value) => {
                      setTelegramToken(value);
                      setTelegramError(undefined);
                    }}
                    onSkip={telegramStep() ? () => void skipTelegram() : undefined}
                    value={telegramToken()}
                  />
                </Match>
                <Match
                  when={
                    activeTelegramScreen() === "bot" &&
                    (telegram()?.state === "connected" || telegram()?.state === "disconnecting") &&
                    telegram()!.username
                  }
                >
                  {(username) => (
                    <TelegramBotPage
                      polling={telegram()?.polling}
                      changed={telegramChanged()}
                      deliveryOff={telegram()?.state === "disconnecting"}
                      pending={telegramPending()}
                      cleanupPending={Boolean(telegram()?.cleanupPending)}
                      disconnectFailed={
                        (telegramDisconnectFailed() !== null && telegramDisconnectFailed() === telegram()?.generation) ||
                        telegram()?.state === "disconnecting"
                      }
                      tokenMissing={Boolean(telegram()?.cleanupCustodyMissing)}
                      disconnecting={busy()}
                      onBack={() => {
                        setTelegramReplacing(false);
                        setTelegramDisconnectFailed(null);
                        setTelegramChanged(false);
                        setTelegramScreen("live");
                        setSettingsOpen(true);
                      }}
                      onDisconnect={() => void disconnectTelegram()}
                      onReplace={() => {
                        setTelegramToken("");
                        setTelegramError(undefined);
                        setTelegramDisconnectFailed(null);
                        setTelegramChanged(false);
                        setTelegramReplacing(true);
                        setTelegramScreen("connect");
                      }}
                      onRetryCleanup={() => void retryTelegramCleanup()}
                      username={username()}
                    />
                  )}
                </Match>
              </Switch>
            )}
          </Match>
        </Switch>
      </SetupNav>
    </SessionFrame>
  );
}
