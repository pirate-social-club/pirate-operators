// Ported from pinned Flows/Wallet/Send; provenance and service departures: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { formatUnits, getAddress, parseUnits } from "viem";
import {
  Button,
  IconArrowSquareOut,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  TextField,
  TextFieldInput,
  TextFieldLabel,
  Type,
} from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { ErrorState, type ErrorStateTone } from "../../ui/error-state.tsx";
import { walletStatusMessage, type WalletStatusKey } from "../wallet-status-locale.ts";
import { HostedSendStatus } from "./hosted-send-status.tsx";
import {
  WalletPortResponseValidationError as ApiClientResponseValidationError,
  WalletPortInputError,
  type WalletSponsoredSendDependencies,
  type WalletSponsoredSendRecord,
  type WalletSendDraft,
  type SigningWallet,
  type RewardTokenTransfer,
} from "../sponsored-send-ports.ts";
import { checkRecipient } from "./winnings-send-model.ts";
import { sameSendQuote, sendUnsettled } from "../quoted-send.ts";
import type { WalletSendQuoteV1 } from "../contracts.ts";
import type { HostedSendOutcome } from "../hosted-send.ts";
import { checkUntilAnswered, type Checking } from "../../../../../packages/page/check-until-answered.ts";
export type { WalletSponsoredSendDependencies } from "../sponsored-send-ports.ts";
type Sender = Readonly<{ address: string }>;
type Step =
  | "loading"
  | "unavailable"
  | "details"
  | "authorization"
  | "verification"
  | "review"
  | "status";

type SendResult = Readonly<{
  tone: ErrorStateTone;
  title: string;
  line: string;
  final?: true;
}>;

/** How long a send may stay unknown before the sheet says so. */
const PATIENCE_MS = 5 * 60_000;
const FINAL = ["confirmed", "cancelled", "reverted", "abandoned"];

const short = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;

/** One line of the review: its name at the start, its value at the end. */
function ReviewRow(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex items-start justify-between gap-6 border-b border-border-soft py-3 last:border-b-0">
      <dt class="shrink-0 text-muted-foreground">{props.label}</dt>
      <dd class="min-w-0 break-words text-end">{props.children}</dd>
    </div>
  );
}

/** The day only when it was not today. */
const askedAt = (value: number) => {
  const at = new Date(value);
  const time = at.toLocaleTimeString(undefined, { timeStyle: "short" });
  return at.toDateString() === new Date().toDateString()
    ? `at ${time}`
    : `on ${at.toLocaleDateString(undefined, { dateStyle: "medium" })} at ${time}`;
};

/** Paper Flows/Wallet/Send: what one recorded send looks like now. */
function sendResult(
  current: WalletSponsoredSendRecord,
  amount: string,
  /** The wallet was asked after this record was read, so it may be out of date. */
  asked: "no" | "paying" | "unanswered",
  /** The sheet has looked for a while without an answer. */
  quiet: boolean,
): SendResult {
  const line = `${amount} to ${short(current.recipient_address)}`;
  const { payment } = current.intent;
  switch (current.status) {
    case "confirmed":
      return { tone: "done", title: "Sent", line, final: true };
    case "cancelled":
      return { tone: "calm", title: "Send cancelled", line: "Nothing was sent.", final: true };
    case "reverted":
      return { tone: "failed", title: "Send failed", line: `Your ${amount} didn’t move.`, final: true };
    case "abandoned":
      return { tone: "calm", title: "Not sent", line: "This send expired. Nothing was sent.", final: true };
  }
  const unconfirmed: SendResult = {
    tone: "uncertain",
    title: "Couldn’t confirm the send",
    line: "Don’t send again yet.",
  };
  const checking: SendResult = quiet ? unconfirmed : { tone: "waiting", title: "Checking this send", line };
  if (current.status === "submitted" || asked === "paying")
    return quiet ? unconfirmed : { tone: "waiting", title: "Sending", line };
  if (asked === "unanswered") return checking;
  if (!payment.everDispatched)
    return { tone: "recoverable", title: "Not sent", line: `${line}. Nothing was sent.` };
  // The wallet answered "cancelled", also its answer when closed while sending.
  // Trying again is safe: it is the same payment, which pays only once.
  if (current.transaction_hash === null && !sendUnsettled(payment))
    return { tone: "recoverable", title: "Couldn’t confirm the send", line: "Check your wallet before you send again." };
  return checking;
}

type WalletSponsoredSendSheetProps = Readonly<{
  accountId: string;
  personaId: string;
  walletAddress: string;
  onClose: () => void;
  onConfirmed?: () => void;
  dependencies?: WalletSponsoredSendDependencies;
  resumeDraft?: WalletSendDraft;
}>;

/** The ordinary Wallet send; tokens need not come from a reward. */
export function WalletSponsoredSendSheet(props: WalletSponsoredSendSheetProps) {
  const dependencies = props.dependencies;
  return dependencies === undefined ? (
    <SponsoredSendUnavailable onClose={props.onClose} />
  ) : (
    <SponsoredSendSheet {...props} dependencies={dependencies} />
  );
}

/** No deployment named: nothing is read, reserved or signed. */
function SponsoredSendUnavailable(props: Readonly<{ onClose: () => void }>) {
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <ModalContent
        class="flex w-full flex-col gap-4 px-5 pb-5 pt-4 md:max-w-[32rem] md:px-7 md:pb-7 md:pt-7"
        mobileSide="bottom"
      >
        <ModalHeader class="text-start">
          <ModalTitle>Send test USDm</ModalTitle>
        </ModalHeader>
        <Type role="alert">Send is not available here.</Type>
        <Button onClick={props.onClose}>Close</Button>
      </ModalContent>
    </Modal>
  );
}

function SponsoredSendSheet(
  props: WalletSponsoredSendSheetProps &
    Readonly<{ dependencies: WalletSponsoredSendDependencies }>,
) {
  const dependencies = props.dependencies;
  const network = dependencies.data.network;
  const USDC = network.token;
  const DECIMALS = network.decimals;
  const locale = liveStatusLocale();
  const words = liveStatusLocaleAttrs(locale);
  const t = (key: WalletStatusKey) => walletStatusMessage(locale, key);
  const [quote, setQuote] = createSignal<WalletSendQuoteV1>();
  const [hostedOutcome, setHostedOutcome] = createSignal<HostedSendOutcome>();
  /** The wallet has been asked in this sheet, and may send from then on. */
  const [hostedAsked, setHostedAsked] = createSignal(false);
  const [earlierSend, setEarlierSend] = createSignal(dependencies.hosted?.asked() ?? null);
  const [step, setStep] = createSignal<Step>("loading");
  const [sender, setSender] = createSignal<Sender>();
  const [balance, setBalance] = createSignal<bigint>();
  const [record, setRecord] = createSignal<WalletSponsoredSendRecord | null>(
    null,
  );
  const [walletAsked, setWalletAsked] = createSignal<false | "pay" | "cancel">(false);
  /** Only a fresh record says what became of an earlier request to the wallet. */
  const showRecord = (next: WalletSponsoredSendRecord | null) => {
    setRecord(next);
    setWalletAsked(false);
  };
  const candidate = props.resumeDraft;
  const resumed =
    candidate?.accountId === props.accountId &&
    candidate.personaId === props.personaId &&
    candidate.walletAddress.toLowerCase() === props.walletAddress.toLowerCase()
      ? candidate
      : undefined;
  const [recipient, setRecipient] = createSignal(resumed?.recipient ?? "");
  const [amount, setAmount] = createSignal(resumed?.amount ?? "");
  const [touched, setTouched] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal("");
  const [reloadRequired, setReloadRequired] = createSignal(false);
  /** An earlier send left in this tab still has the wallet. */
  const [heldHere, setHeldHere] = createSignal(false);
  const reload = () =>
    dependencies.reload ? dependencies.reload() : window.location.reload();
  const [returnConflict, setReturnConflict] = createSignal(false);
  let returnChecked = false;
  const [idempotencyKey, setIdempotencyKey] = createSignal(
    resumed?.idempotencyKey ?? crypto.randomUUID(),
  );
  const signInAbort = new AbortController();
  let alive = true;
  let wallet: SigningWallet | undefined;
  const notification = {
    personaId: props.personaId,
    address: props.walletAddress,
    confirmed: props.onConfirmed,
  };
  const owner = {
    accountId: props.accountId,
    personaId: props.personaId,
    address: props.walletAddress,
  };
  const reported = new Set<string>();
  createEffect(record, (current) => {
    if (
      !alive ||
      current?.status !== "confirmed" ||
      reported.has(current.send_id) ||
      current.persona_id !== notification.personaId ||
      props.personaId !== notification.personaId ||
      props.walletAddress !== notification.address ||
      current.sender_address.toLowerCase() !==
        notification.address.toLowerCase()
    )
      return;
    reported.add(current.send_id);
    notification.confirmed?.();
  });
  const shutdown = () => {
    alive = false;
    signInAbort.abort();
    wallet?.dispose();
    wallet = undefined;
  };
  createEffect(
    () => [props.accountId, props.personaId, props.walletAddress] as const,
    ([accountId, personaId, address]) => {
      if (
        accountId !== owner.accountId ||
        personaId !== owner.personaId ||
        address !== owner.address
      ) {
        shutdown();
        setStep("unavailable");
        setError(
          "The account changed. Reopen Send.",
        );
      }
    },
  );
  onCleanup(shutdown);
  const close = () => {
    try {
      dependencies.continuation?.forget(idempotencyKey());
    } catch {
      /* A form hint grants no authority. */
    }
    // The first read may have been too early to see the send, and a wallet that
    // never answered may have sent.
    if (hostedOutcome() !== undefined || hostedAsked()) notification.confirmed?.();
    shutdown();
    props.onClose();
  };
  const requestClose = () => {
    if (!busy() && !submitting()) close();
  };
  const run = async (operation: () => Promise<void>) => {
    if (busy() || !alive) return;
    setBusy(true);
    setError("");
    setHeldHere(false);
    try {
      await operation();
    } catch (cause) {
      if (alive) {
        if (cause instanceof ApiClientResponseValidationError)
          versionMismatch();
        else if (cause instanceof WalletPortInputError) {
          setError(cause.message);
          setHeldHere(cause.reload);
          // After a visit to the wallet the form would offer a second send.
          if (hostedOutcome() === undefined) setStep("details");
        } else {
          setError(
            "The send could not be completed. Check its recorded status before trying again.",
          );
          setStep("status");
        }
      }
    } finally {
      if (alive) setBusy(false);
    }
  };
  const versionMismatch = () => {
    setReloadRequired(true);
    setStep("unavailable");
    setError(
      "Wallet information could not be checked. Reload the page and check the recorded send before continuing.",
    );
  };
  const requireVerification = () => {
    setStep("verification");
    setError("");
  };
  const verify = () =>
    run(async () => {
      const to = recipientCheck();
      const value = amountCheck();
      const current = record();
      if (current !== null && current.status !== "reserved") {
        await refresh();
        return;
      }
      if (current === null && (!to.ok || !value.ok)) {
        setStep("details");
        return;
      }
      const draft: WalletSendDraft = {
        accountId: owner.accountId,
        personaId: owner.personaId,
        walletAddress: owner.address,
        recipient: current?.recipient_address ?? (to.ok ? to.address : ""),
        amount:
          current === null
            ? amount().trim()
            : formatUnits(BigInt(current.amount_atomic), DECIMALS),
        idempotencyKey: idempotencyKey(),
        sendId: current?.send_id ?? null,
      };
      if (!dependencies.continuation) {
        versionMismatch();
        return;
      }
      const path = dependencies.continuation.remember(draft);
      if (dependencies.navigate) dependencies.navigate(path);
      else window.location.assign(path);
    });
  const format = (atomic: bigint) =>
    `${formatUnits(atomic, DECIMALS)} ${network.symbol}`;
  const recipientCheck = () =>
    checkRecipient(recipient(), sender()?.address ?? props.walletAddress, USDC);
  const amountCheck = () => {
    if (
      !new RegExp(`^(?:0|[1-9][0-9]*)(?:\\.[0-9]{1,${DECIMALS}})?$`, "u").test(
        amount().trim(),
      )
    ) {
      return {
        ok: false as const,
        message: `Enter an amount with up to ${DECIMALS} decimal places.`,
      };
    }
    const atomic = parseUnits(amount().trim(), DECIMALS);
    if (atomic <= 0n)
      return { ok: false as const, message: "Enter an amount above zero." };
    if (balance() === undefined || atomic > balance()!) {
      return {
        ok: false as const,
        message: `This wallet does not hold that much ${network.symbol}.`,
      };
    }
    return { ok: true as const, atomic };
  };
  const refresh = async () => {
    const current = await dependencies.data.read(props.personaId);
    if (!alive) return;
    showRecord(current);
    if (
      !returnChecked &&
      resumed !== undefined &&
      (resumed.sendId === null
        ? current !== null
        : current?.send_id !== resumed.sendId)
    ) {
      returnChecked = true;
      setReturnConflict(true);
      setError(
        "Nothing new was signed. Check your last send.",
      );
      setStep(current === null ? "unavailable" : "status");
      return;
    }
    returnChecked = true;
    setStep(
      current?.status === "reserved" && current.verification_required
        ? "verification"
        : current === null
          ? "details"
          : "status",
    );
  };
  const refreshBalance = async () => {
    const assigned = await dependencies.data.sender(props.personaId);
    if (getAddress(assigned.address) !== getAddress(props.walletAddress))
      throw new Error("wallet_assignment_mismatch");
    const held = await dependencies.data.tokenBalance(USDC, assigned.address);
    if (!alive) return;
    setSender(assigned);
    setBalance(held);
    if (resumed === undefined && held !== undefined)
      setAmount(formatUnits(held, DECIMALS));
  };
  onSettled(() => {
    void Promise.resolve().then(async () => {
      try {
        await Promise.all([refresh(), refreshBalance()]);
      } catch (cause) {
        if (alive) {
          if (cause instanceof ApiClientResponseValidationError)
            versionMismatch();
          else setStep("unavailable");
        }
      }
    });
  });
  const openWallet = async () => {
    if (wallet !== undefined) return wallet;
    const opened = await dependencies.openWallet();
    if (!alive) {
      opened.dispose();
      throw new Error("wallet_session_closed");
    }
    wallet = opened;
    return opened;
  };
  const transfer = (
    current: WalletSponsoredSendRecord,
  ): RewardTokenTransfer => {
    const assigned = sender();
    if (assigned === undefined) throw new Error("wallet_sender_unavailable");
    return {
      sender: assigned.address,
      token: USDC,
      recipient: current.recipient_address,
      amountAtomic: current.amount_atomic,
      chainId: network.chainId,
    };
  };
  const matches = (
    current: WalletSponsoredSendRecord,
    intended: RewardTokenTransfer,
  ) =>
    current.persona_id === props.personaId &&
    current.chain_id === network.chainId &&
    getAddress(current.sender_address) === getAddress(intended.sender) &&
    getAddress(current.token_address) === getAddress(intended.token) &&
    getAddress(current.recipient_address) === getAddress(intended.recipient) &&
    current.amount_atomic === intended.amountAtomic;
  const authorize = async (
    current: WalletSponsoredSendRecord,
    action: "pay" | "cancel" = "pay",
  ) => {
    if (returnConflict()) return;
    if (current.status === "reserved" && current.verification_required) {
      requireVerification();
      return;
    }
    if (
      ["confirmed", "cancelled", "reverted", "abandoned"].includes(
        current.status,
      ) ||
      current.authorization === null
    ) {
      await refresh();
      return;
    }
    const fresh = await dependencies.data.read(props.personaId);
    if (!alive) return;
    if (
      fresh?.send_id === current.send_id &&
      fresh.status === "reserved" &&
      fresh.verification_required
    ) {
      showRecord(fresh);
      requireVerification();
      return;
    }
    if (
      fresh === null ||
      fresh.send_id !== current.send_id ||
      ["confirmed", "cancelled", "reverted", "abandoned"].includes(
        fresh.status,
      ) ||
      fresh.authorization === null ||
      sendUnsettled(fresh.intent.payment) ||
      fresh.intent.payment.guardNonce !== current.intent.payment.guardNonce ||
      !sameSendQuote(fresh.intent.quote, current.intent.quote) ||
      fresh.chain_id !== current.chain_id ||
      fresh.token_address !== current.token_address ||
      fresh.sender_address !== current.sender_address ||
      fresh.recipient_address !== current.recipient_address ||
      fresh.amount_atomic !== current.amount_atomic
    ) {
      showRecord(fresh);
      setStep("status");
      setError("Nothing new was signed. Check your last send.");
      return;
    }
    const intended = transfer(fresh);
    if (!matches(fresh, intended)) {
      showRecord(fresh);
      setStep("status");
      setError("The wallet changed. Nothing was signed.");
      return;
    }
    const currentWallet = await openWallet();
    if (!(await currentWallet.restoreAuthorization())) {
      if (alive) setStep("authorization");
      return;
    }
    if (!alive) return;
    // From here the send may leave, whatever the record on screen says.
    setWalletAsked(action);
    const approval = await currentWallet.approveRecorded(fresh, action);
    if (!alive) return;
    setSubmitting(true);
    setStep("status");
    try {
      showRecord(await dependencies.data.submit(fresh.send_id, approval));
    } catch (cause) {
      try {
        await refresh();
      } catch {
        /* A failed read cannot authorize another submission. */
      }
      if (!alive) return;
      if (cause instanceof ApiClientResponseValidationError) versionMismatch();
      else if (
        dependencies.verificationRequired?.(cause) === true &&
        record()?.status === "reserved"
      )
        requireVerification();
      else
        setError(
          "The send may have reached the network. Check its status; do not send again.",
        );
    } finally {
      if (alive) setSubmitting(false);
    }
  };
  const begin = () =>
    run(async () => {
      setTouched(true);
      const to = recipientCheck(),
        value = amountCheck();
      if (!to.ok || !value.ok) return;
      const preview = await dependencies.data.preview(
        to.address,
        value.atomic.toString(),
      );
      if (!alive) return;
      setQuote(preview);
      const current = await openWallet();
      const restored = await current.restoreAuthorization();
      if (alive) setStep(restored ? "review" : "authorization");
    });
  const signIn = () =>
    run(async () => {
      const authenticated = await dependencies.reauthorize(signInAbort.signal);
      if (!alive || !authenticated) return;
      wallet?.dispose();
      wallet = undefined;
      const current = await openWallet();
      const restored = await current.restoreAuthorization();
      if (!alive) return;
      if (!restored) {
        setError(
          "Wallet authorization could not be restored. Sign in again from the Wallet page.",
        );
        return;
      }
      setStep("review");
    });
  const confirm = () =>
    run(async () => {
      if (dependencies.hosted) {
        setSubmitting(true);
        setStep("status");
        try {
          const result = await dependencies.hosted.open(
            signInAbort.signal,
            () => setHostedAsked(true),
          );
          if (alive) setHostedOutcome(result);
          // Whatever the wallet answered, money may have moved there, also when
          // the member closed this sheet before the answer.
          notification.confirmed?.();
        } finally {
          if (alive) setSubmitting(false);
        }
        return;
      }
      const to = recipientCheck();
      const value = amountCheck();
      const assigned = sender();
      if (!to.ok || !value.ok || assigned === undefined) {
        setStep("details");
        return;
      }
      let reserved: WalletSponsoredSendRecord;
      try {
        reserved = await dependencies.data.reserve(
          props.personaId,
          to.address,
          value.atomic.toString(),
          idempotencyKey(),
          quote()!,
        );
      } catch (cause) {
        if (!alive) return;
        if (cause instanceof ApiClientResponseValidationError) {
          versionMismatch();
          return;
        }
        if (dependencies.verificationRequired?.(cause) === true) {
          requireVerification();
          return;
        }
        try {
          await refresh();
        } catch {
          setStep("unavailable");
        }
        setError(
          "Nothing new was signed. Check your last send.",
        );
        return;
      }
      if (!alive) return;
      // Another tab prepared this send under its own quote. What is signed is
      // that quote, so its numbers are reviewed first.
      if (
        reserved.status === "reserved" &&
        reserved.recipient_address.toLowerCase() === to.address.toLowerCase() &&
        reserved.amount_atomic === value.atomic.toString() &&
        !sameSendQuote(reserved.intent.quote, quote()!)
      ) {
        setQuote(reserved.intent.quote);
        setError("Another tab prepared this send. Check the fee.");
        return;
      }
      showRecord(reserved);
      setStep("status");
      if (reserved.status === "reserved" && reserved.verification_required) {
        requireVerification();
        return;
      }
      const intended: RewardTokenTransfer = {
        sender: assigned.address,
        token: USDC,
        recipient: to.address,
        amountAtomic: value.atomic.toString(),
        chainId: network.chainId,
      };
      if (
        !matches(reserved, intended) ||
        reserved.status !== "reserved" ||
        reserved.authorization === null
      ) {
        setError(
          "Nothing new was signed. Check your last send.",
        );
        return;
      }
      await authorize(reserved);
    });
  /** The earlier send has ended, so this is a new one; `again` fills it in alike. */
  const startNew = (again?: WalletSponsoredSendRecord) =>
    run(async () => {
      await refreshBalance();
      if (!alive) return;
      setReturnConflict(false);
      setIdempotencyKey(crypto.randomUUID());
      showRecord(null);
      setRecipient(again?.recipient_address ?? "");
      if (again) setAmount(formatUnits(BigInt(again.amount_atomic), DECIMALS));
      setTouched(false);
      setStep("details");
    });
  /** The wallet said for certain that nothing was sent. */
  const hostedAgain = () => {
    setHostedOutcome(undefined);
    setHostedAsked(false);
    setEarlierSend(dependencies.hosted!.asked());
    setError("");
    setStep("details");
  };
  const max = () =>
    run(async () => {
      const to = recipientCheck();
      setTouched(true);
      if (!to.ok) return;
      const preview = await dependencies.data.preview(to.address, "max");
      if (!alive) return;
      setAmount(formatUnits(BigInt(preview.amountAtomic), DECIMALS));
      setQuote(preview);
    });
  const [quiet, setQuiet] = createSignal(false);
  const resultOf = (current: WalletSponsoredSendRecord) => {
    const asked = walletAsked();
    return sendResult(
      current,
      format(BigInt(current.amount_atomic)),
      !asked ? "no" : busy() && asked === "pay" ? "paying" : "unanswered",
      quiet(),
    );
  };
  /** One read of what became of the send. It never signs or sends. */
  const look = async () => {
    const current = record();
    if (!alive || current === null) return false;
    try {
      const next = await dependencies.data.reconcile(current.send_id);
      // Something newer is on screen already.
      if (!alive || record() !== current) return false;
      const final = FINAL.includes(next.status);
      // While the wallet is open, only an answer replaces "Sending".
      if (busy() && !final && next.status !== "submitted") return false;
      showRecord(next);
      if (final) setError("");
      return final;
    } catch (cause) {
      if (alive && !busy() && cause instanceof ApiClientResponseValidationError) {
        versionMismatch();
        return "quiet" as const;
      }
      throw cause;
    }
  };
  const unknown = createMemo(() => {
    const current = record();
    if (step() !== "status" || current === null) return false;
    const now = resultOf(current);
    return !now.final && now.tone !== "recoverable";
  });
  let checks: Checking | undefined;
  createEffect(unknown, (active) => {
    if (!active) return;
    const own = checkUntilAnswered({ ask: look, patienceMs: PATIENCE_MS, onQuiet: setQuiet });
    checks = own;
    return () => {
      own.stop();
      setQuiet(false);
    };
  });
  const balanceText = () =>
    `Balance ${balance() === undefined ? "unavailable" : format(balance()!)}`;
  const cancelSend = () =>
    run(async () => {
      const current = record()!;
      if (!current.intent.payment.everDispatched) {
        const next = await dependencies.data.cancel(current.send_id);
        if (alive) showRecord(next);
      } else await authorize(current, "cancel");
    });
  /** The dialog keeps one name; these steps show their own heading. */
  const ownHeading = () =>
    step() === "review" ||
    (step() === "status" && (record() !== null || dependencies.hosted !== undefined));
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
      modal={dependencies.externalWalletOwnsFocus ? false : undefined}
    >
      <ModalContent
        class="flex max-h-[88dvh] min-h-[360px] w-full flex-col gap-4 overflow-y-auto px-5 pb-6 pt-4 md:max-w-[480px] md:px-7 md:pb-7 md:pt-7"
        mobileSide="bottom"
        // A press in the wallet's own window asks to close as this button does,
        // so meanwhile only the button below closes.
        hideCloseButton={!!dependencies.hosted && busy()}
      >
        <ModalHeader class="text-start">
          <ModalTitle class={ownHeading() ? "sr-only" : undefined}>
            Send {network.symbol}
          </ModalTitle>
          <Show when={step() === "review"}>
            <Type as="h2" variant="h3">
              Review
            </Type>
          </Show>
          <Show when={dependencies.hosted && step() !== "status" && !error()}>
            <Show
              when={earlierSend()}
              fallback={
                // Under the close button, so it needs no room beside it.
                <ModalDescription class="-me-14">
                  <span {...words}>{network.feeDescription}</span>
                </ModalDescription>
              }
            >
              {(at) => (
                <div class="flex flex-col items-start gap-2">
                  <ModalDescription>
                    You asked your wallet to send {askedAt(at())}. Check there first.
                  </ModalDescription>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      dependencies.hosted!.putAway();
                      setEarlierSend(null);
                    }}
                  >
                    Dismiss
                  </Button>
                </div>
              )}
            </Show>
          </Show>
        </ModalHeader>
        {/* A recorded send shows it in place of its own line. */}
        <Show when={step() === "status" && record() ? null : error()}>
          {(message) => (
            <Type role="alert" class="text-destructive-text break-words">
              {message()}
            </Type>
          )}
        </Show>
        <Switch>
          <Match when={step() === "loading"}>
            <div role="status" class="flex flex-1 flex-col justify-center">
              <ErrorState centered headingLevel="h2" tone="waiting" title="Opening your wallet" />
            </div>
          </Match>
          <Match when={step() === "unavailable"}>
            <Show when={!error()}>
              <Type role="alert">
                Your wallet or send record could not be loaded.
              </Type>
            </Show>
            <Show when={reloadRequired()}>
              <Button onClick={reload}>
                Reload wallet
              </Button>
            </Show>
            <Button onClick={requestClose}>Close</Button>
          </Match>
          <Match when={step() === "verification"}>
            <Show when={!error()}>
              <Type>
                Verify your palm with the Very.org app before sending. Your send
                details will be kept for your return.
              </Type>
            </Show>
            <Button disabled={busy()} onClick={() => void verify()}>
              Verify palm
            </Button>
            <Button
              variant="ghost"
              disabled={busy()}
              onClick={() => void run(refresh)}
            >
              Check status
            </Button>
          </Match>
          <Match when={step() === "details"}>
            <div class="flex flex-col gap-4">
              <Show when={dependencies.hosted}>
                <Type class="text-sm">{balanceText()}</Type>
              </Show>
              <Show when={!dependencies.hosted}>
                <TextField
                  value={recipient()}
                  onChange={setRecipient}
                  validationState={
                    touched() && !recipientCheck().ok ? "invalid" : "valid"
                  }
                >
                  <TextFieldLabel>To</TextFieldLabel>
                  <TextFieldInput
                    placeholder="0x…"
                    autocomplete="off"
                    spellcheck={false}
                  />
                </TextField>
                <Show when={touched() && !recipientCheck().ok}>
                  <Type role="alert" class="text-sm text-destructive-text">
                    {(() => {
                      const check = recipientCheck();
                      return check.ok ? "" : check.message;
                    })()}
                  </Type>
                </Show>
                <TextField
                  value={amount()}
                  onChange={setAmount}
                  validationState={
                    touched() && !amountCheck().ok ? "invalid" : "valid"
                  }
                >
                  <div class="flex items-baseline justify-between gap-3">
                    <TextFieldLabel>Amount</TextFieldLabel>
                    <span class="text-sm text-muted-foreground">
                      {balanceText()}
                    </span>
                  </div>
                  <div class="relative">
                    <TextFieldInput
                      class="pe-40"
                      inputmode="decimal"
                      autocomplete="off"
                    />
                    <div class="absolute inset-y-0 end-1 flex items-center gap-1">
                      <span class="text-sm text-muted-foreground">
                        {network.symbol}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy()}
                        onClick={() => void max()}
                      >
                        Max
                      </Button>
                    </div>
                  </div>
                </TextField>
                <Show when={touched() && !amountCheck().ok}>
                  <Type role="alert" class="text-sm text-destructive-text">
                    {amountCheck().ok ? "" : amountCheck().message}
                  </Type>
                </Show>
              </Show>
              <Show
                when={heldHere()}
                fallback={
                  <Show
                    when={dependencies.hosted}
                    fallback={
                      <Button disabled={busy()} onClick={() => void begin()}>
                        Next
                      </Button>
                    }
                  >
                    {/* The wallet reviews recipient, amount and fee itself. */}
                    <Button disabled={busy()} onClick={() => void confirm()} {...words}>
                      {t("sendContinue")}
                    </Button>
                  </Show>
                }
              >
                <Button onClick={reload}>Reload</Button>
              </Show>
              <Show when={dependencies.hosted}>
                {/* The wallet may never answer. Nothing was asked of it yet. */}
                <Show
                  when={!busy()}
                  fallback={<Button variant="outline" onClick={close}>Cancel</Button>}
                >
                  <Button
                    variant="outline"
                    onClick={() => void run(() => dependencies.hosted!.history())}
                  >
                    <span {...words}>{t("sendHistory")}</span>
                  </Button>
                </Show>
              </Show>
            </div>
          </Match>
          <Match when={step() === "authorization"}>
            <Show when={!error()}>
              <Type>
                Your wallet authorization has ended. Use the usual sign-in to
                reconnect it before sending.
              </Type>
            </Show>
            <Button disabled={busy()} onClick={() => void signIn()}>
              Sign in
            </Button>
          </Match>
          <Match when={step() === "review"}>
            <div class="flex flex-col gap-4">
              <dl class="text-sm">
                <ReviewRow label="Amount">
                  {(() => {
                    const check = amountCheck();
                    return check.ok ? format(check.atomic) : "Invalid";
                  })()}
                </ReviewRow>
                <ReviewRow label="From">{short(sender()?.address ?? props.walletAddress)}</ReviewRow>
                {/* Shown whole: this is the last chance to check it. */}
                <ReviewRow label="To">{recipient()}</ReviewRow>
                <ReviewRow label="Network">{network.label}</ReviewRow>
                <ReviewRow label="Fee">
                  <span {...words}>
                    {walletStatusMessage(locale, "sendFeeLimit", {
                      amount: `${formatUnits(BigInt(quote()!.fee.reserveAtomic), quote()!.fee.decimals)} ${quote()!.fee.symbol.replace(/^test /u, "")}`,
                    })}
                  </span>
                </ReviewRow>
              </dl>
              <Button disabled={busy()} onClick={() => void confirm()}>
                {(() => {
                  const check = amountCheck();
                  return check.ok ? `Send ${format(check.atomic)}` : "Send";
                })()}
              </Button>
              <Button
                variant="ghost"
                disabled={busy()}
                onClick={() => setStep("details")}
              >
                Change
              </Button>
            </div>
          </Match>
          <Match when={step() === "status"}>
            <div class="flex flex-1 flex-col gap-4" aria-live="polite">
              <Show when={record()}>
                {(current) => {
                  const result = () => resultOf(current());
                  // A send nobody can confirm keeps its own warning.
                  const reason = () => (result().tone === "uncertain" ? "" : error());
                  const ready = () =>
                    !busy() &&
                    (current().status !== "reserved" ||
                      (!returnConflict() && sender() !== undefined));
                  return (
                    <>
                      <div class="flex flex-1 flex-col justify-center">
                        <ErrorState
                          centered
                          headingLevel="h2"
                          tone={result().tone}
                          title={result().title}
                        >
                          <Type
                            role={reason() ? "alert" : undefined}
                            class={reason() ? "text-destructive-text break-words" : "text-muted-foreground"}
                          >
                            {reason()
                              ? `${format(BigInt(current().amount_atomic))} to ${short(current().recipient_address)}. ${reason()}`
                              : result().line}
                            <Show when={current().transaction_hash}>
                              {(hash) => (
                                <a
                                  class="ms-1 inline-flex size-6 items-center justify-center align-middle"
                                  href={network.explorerTransactionUrl(hash())}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label="View transaction"
                                >
                                  <IconArrowSquareOut class="size-4" />
                                </a>
                              )}
                            </Show>
                          </Type>
                        </ErrorState>
                      </div>
                      <Switch>
                        <Match when={result().final}>
                          <Show when={current().status === "confirmed"}>
                            <Button size="lg" disabled={busy()} onClick={requestClose}>
                              Done
                            </Button>
                          </Show>
                          <Button
                            size="lg"
                            variant={
                              current().status === "confirmed"
                                ? "outline"
                                : "default"
                            }
                            disabled={busy()}
                            onClick={() =>
                              void startNew(
                                ["reverted", "abandoned"].includes(current().status)
                                  ? current()
                                  : undefined,
                              )
                            }
                          >
                            {["reverted", "abandoned"].includes(
                              current().status,
                            )
                              ? "Try again"
                              : "New send"}
                          </Button>
                        </Match>
                        {/* No Cancel here: a payment approved from another
                            account in the wallet can still arrive after it. */}
                        <Match when={result().tone === "uncertain"}>
                          <Button size="lg" onClick={() => checks?.again()}>
                            Check again
                          </Button>
                        </Match>
                        <Match when={result().tone === "recoverable"}>
                          <Show
                            when={
                              current().status === "reserved" &&
                              current().verification_required
                            }
                            fallback={
                              <Show when={current().authorization !== null}>
                                <Button
                                  size="lg"
                                  disabled={!ready()}
                                  onClick={() =>
                                    void run(() => authorize(current()))
                                  }
                                >
                                  Try again
                                </Button>
                              </Show>
                            }
                          >
                            <Button
                              size="lg"
                              disabled={busy() || returnConflict()}
                              onClick={requireVerification}
                            >
                              Verify palm
                            </Button>
                          </Show>
                          <Button
                            size="lg"
                            variant="outline"
                            disabled={busy()}
                            onClick={() => void cancelSend()}
                          >
                            Cancel
                          </Button>
                        </Match>
                      </Switch>
                    </>
                  );
                }}
              </Show>
              <Show when={dependencies.hosted}>
                <HostedSendStatus
                  submitting={submitting()}
                  asked={hostedAsked()}
                  busy={busy()}
                  outcome={hostedOutcome()}
                  transactionUrl={network.explorerTransactionUrl}
                  onAgain={hostedAgain}
                  onHistory={() => void run(() => dependencies.hosted!.history())}
                  onClose={close}
                />
              </Show>
              <Show when={!dependencies.hosted && record() === null}>
                <Button
                  variant="outline"
                  disabled={busy()}
                  onClick={() => void run(refresh)}
                >
                  Check again
                </Button>
              </Show>
              <Show when={!dependencies.hosted && record() === null}>
                <Button
                  variant="ghost"
                  disabled={busy() || submitting()}
                  onClick={requestClose}
                >
                  Close
                </Button>
              </Show>
            </div>
          </Match>
        </Switch>
      </ModalContent>
    </Modal>
  );
}
