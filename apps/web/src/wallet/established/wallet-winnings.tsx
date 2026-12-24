// Independently ported 2026-11-11; exact source/blob and adaptations: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import type { JSX } from "@solidjs/web";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
} from "solid-js";
import {
  Button,
  Card,
  cn,
  IconCaretRight,
  IconGift,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Spinner,
  Type,
} from "../../design-system.ts";
import type {
  ClaimOutcome,
  RewardCredit,
  RewardWalletView,
} from "../../../../../packages/rewards/contracts.ts";
import type { LocaleCode } from "../../locale.ts";
import { liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { StatusGlyph } from "../../ui/error-state.tsx";
import { walletStatusMessage, type WalletStatusKey } from "../wallet-status-locale.ts";
type RewardClaimData = {
  credits(): Promise<{ items: readonly RewardCredit[] }>;
  claim(id: string): Promise<{ outcome: ClaimOutcome; credit: RewardCredit }>;
};
import {
  activityViews,
  claimCard,
  ClaimStillOpenError,
  claimStep,
  isOtherWallet,
  outOfTime,
  verifyToClaimUrl,
  type ActivityView,
} from "./winnings-model.ts";

const TERMINAL_CLAIM_ERROR_CODES = new Set([
  "reward_credit_expired",
  "reward_claim_not_available",
  "reward_verification_expired",
]);

function isTerminalClaimUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error ? error.status : undefined;
  const code = "code" in error ? error.code : undefined;
  if (status === 410) return true;
  return typeof code === "string" && TERMINAL_CLAIM_ERROR_CODES.has(code);
}

export type WalletWinningsProps = Readonly<{
  data: Pick<RewardClaimData, "credits" | "claim">;
  /** The prize that asked for the palm scan. After it, every prize is claimed. */
  resumeCreditId?: string;
  navigate?: (url: string) => void | Promise<void>;
  currentCredits?: readonly RewardCredit[];
  /** When the server last said how they stand. What a claim changed here is no read. */
  creditsReadAt?: number;
  drawings?: RewardWalletView["drawings"];
  locale?: LocaleCode;
  disabled?: boolean;
  /** Called once the resumed claim starts, so the caller can drop it from the URL. */
  onResumeConsumed?: () => void;
  /** Whose wallet is paid. Asked on the sheet before a claim. */
  walletLabel: string;
  /** Show only winnings belonging to the selected wallet persona. */
  personaId?: string;
  /** A prize ran out of time on this page: the wallet is read again. */
  onLapsed?: () => void;
  /** Show only winnings on this chain, the row's own. */
  chainId?: number;
}>;

/** A ticket, drawn like the kit's icons, which have none. */
function TicketIcon() {
  return (
    <svg aria-hidden="true" class="size-5" viewBox="0 0 256 256" fill="none" stroke="currentColor" stroke-width="16" stroke-linejoin="round">
      <path d="M32 64H224V100A28 28 0 0 0 224 156V192H32V156A28 28 0 0 0 32 100Z" />
      <path d="M160 64V192" />
    </svg>
  );
}

function RowIcon(props: { kind: ActivityView["kind"]; muted?: boolean }) {
  return (
    <span
      class={cn(
        "grid size-10 shrink-0 place-items-center rounded-full bg-secondary",
        props.kind === "prize" && !props.muted ? "text-warning" : "text-muted-foreground",
      )}
    >
      <Show when={props.kind === "prize"} fallback={<TicketIcon />}>
        <IconGift class="size-5" />
      </Show>
    </span>
  );
}

function ActivityRow(props: { view: ActivityView; onMore: () => void }) {
  const content = () => (
    <>
      <RowIcon kind={props.view.kind} muted={props.view.state === "expired"} />
      <span class="flex min-w-0 flex-1 flex-col text-start">
        <Type as="span" variant="body-strong"><bdi>{props.view.name}</bdi></Type>
        <Show when={props.view.line}>
          <Type
            as="span"
            variant="caption"
            class={cn("text-sm", props.view.state === "cannotClaim" && "text-warning")}
          >
            {props.view.line}
          </Type>
        </Show>
      </span>
      <Type
        as="span"
        variant="body-strong"
        class={cn(
          "shrink-0",
          props.view.state === "paid" && "text-success",
          (props.view.kind === "drawing" || props.view.state === "expired") && "text-muted-foreground",
        )}
      >
        <bdi>{props.view.end}</bdi>
      </Type>
    </>
  );
  return (
    <li>
      <Show
        when={props.view.more}
        fallback={<div class="flex min-h-16 items-center gap-3 py-2">{content()}</div>}
      >
        <button
          type="button"
          class="flex min-h-16 w-full items-center gap-3 rounded-md py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => props.onMore()}
        >
          {content()}
          <IconCaretRight class="size-5 shrink-0 text-muted-foreground rtl:-scale-x-100" />
        </button>
      </Show>
    </li>
  );
}

/** Spec 015 §5.2a: held pool winnings and the verify-to-claim action. */
export function WalletWinnings(props: WalletWinningsProps) {
  const [credits, setCredits] = createSignal<readonly RewardCredit[]>();
  const [loaded, setLoaded] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal<{ text: string; open?: readonly string[] }>();
  const setNotice = (text: string, open?: readonly string[]) =>
    setMessage(text ? { text, open } : undefined);
  const [confirming, setConfirming] = createSignal(false);
  const [more, setMore] = createSignal<ActivityView>();
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: WalletStatusKey, values?: Record<string, string>) =>
    walletStatusMessage(locale(), key, values);
  let alive = true;
  let lastResumed: string | undefined;
  let askedAt = 0;
  // The time left runs on while the page is open. A hidden tab may stop its
  // timers, so the clock is also read when somebody comes back.
  const [now, setNow] = createSignal(Date.now());
  const tick = () => void setNow(Date.now());
  const clock = setInterval(tick, 1000);
  document.addEventListener("visibilitychange", tick);
  onCleanup(() => {
    alive = false;
    clearInterval(clock);
    document.removeEventListener("visibilitychange", tick);
  });
  const navigate = (url: string) =>
    (props.navigate ?? ((next: string) => window.location.assign(next)))(url);

  // While rewards are disabled the API answers unavailable. Without known
  // winnings a failed load renders nothing rather than alarming every user.
  const load = async (): Promise<boolean> => {
    setFailed(false);
    try {
      setCredits((await props.data.credits()).items);
      return true;
    } catch {
      setFailed(credits() !== undefined);
      return false;
    }
  };

  /** One prize after another, each asked for once. One scan is enough for all. */
  const claim = async (creditIds: readonly string[], resumed: boolean) => {
    setBusy(true);
    setNotice("");
    let lapsed = false;
    const unconfirmed: string[] = [];
    try {
      for (const [index, creditId] of creditIds.entries()) {
        // An answer can say something about the prizes behind it too.
        if (index > 0 && !card()?.creditIds.includes(creditId)) continue;
        let result: Awaited<ReturnType<RewardClaimData["claim"]>>;
        try {
          result = await props.data.claim(creditId);
        } catch (error) {
          if (!alive) return;
          if (isTerminalClaimUnavailableError(error)) {
            lapsed = true;
            await load();
            if (!alive) return;
            continue;
          }
          // The same for every prize of this account, and trying again changes nothing.
          if (isOtherWallet(error)) {
            setNotice(t("otherWallet"));
            return;
          }
          unconfirmed.push(creditId);
          // Nobody knows how this one ended, so no other one is asked for.
          if (!(error instanceof ClaimStillOpenError)) break;
          continue;
        }
        if (!alive) return;
        setCredits((current) =>
          current?.map((item) =>
            item.credit_id === creditId ? result.credit : item,
          ),
        );
        const step = claimStep(result.outcome);
        if (step.kind === "verify") {
          if (resumed) {
            setNotice(t("palmClaimNotReady"));
            return;
          }
          await navigate(verifyToClaimUrl(creditId));
          return;
        }
        // The palm belongs to another account, for every prize of this one.
        if (step.kind === "held") break;
        if (step.kind === "unavailable") lapsed = true;
      }
      if (!alive) return;
      if (unconfirmed.length) setNotice(t("claimUnconfirmed"), unconfirmed);
      else if (lapsed) setNotice(t("rewardUnavailable"));
    } catch {
      if (alive) setNotice(t("claimUnconfirmed"));
    } finally {
      if (alive) setBusy(false);
    }
  };

  // Start after the settle callback returns: Solid 2 rejects signal writes
  // made synchronously inside effect callbacks.
  onSettled(() => {
    void Promise.resolve()
      .then(load)
      .then((ok) => {
        if (alive && ok) setLoaded(true);
      });
  });

  createEffect(
    () => [loaded(), props.resumeCreditId, props.disabled] as const,
    ([isLoaded, resume, isDisabled]) => {
      if (!resume) {
        lastResumed = undefined;
        return;
      }
      if (!isLoaded || isDisabled || resume === lastResumed) return;
      lastResumed = resume;
      void Promise.resolve().then(() => {
        if (!alive) return;
        props.onResumeConsumed?.();
        const others = card()?.creditIds.filter((id) => id !== resume) ?? [];
        return claim([resume, ...others], true);
      });
    },
  );

  const read = createMemo(() => ({
    at: props.creditsReadAt ?? Date.now(),
    rows: (props.currentCredits ?? credits() ?? []).filter(
      (credit) =>
        props.chainId === undefined || credit.chain_id === props.chainId,
    ),
  }));
  // Ids as one string, so that a second that changes nothing redraws nothing.
  // One that the server still called open after its time stays open: then this
  // device's clock is ahead, and the server decides.
  const lapsed = createMemo(() =>
    outOfTime(read().rows, now())
      .filter((credit) => credit.claim.claim_by! > read().at)
      .map((credit) => credit.credit_id)
      .join(" "),
  );
  const known = createMemo(() => {
    const over = new Set(lapsed().split(" "));
    return read().rows.map((credit) =>
      over.has(credit.credit_id)
        ? { ...credit, claim: { ...credit.claim, status: "expired" as const } }
        : credit,
    );
  });
  createEffect(
    () => [now(), busy() || !outOfTime(read().rows, now()).length] as const,
    ([at, settled]) => {
      // A claim reads the wallet itself. Otherwise the server is asked what
      // became of the prize, at most once a minute.
      if (settled || at - askedAt < 60_000) return;
      askedAt = at;
      void Promise.resolve().then(() => {
        if (alive) props.onLapsed?.();
      });
    },
  );
  const card = createMemo(() => claimCard(known(), locale(), now()));
  // A sheet that went with its last prize does not come back with another one.
  createEffect(
    () => confirming() && !card(),
    (gone) => {
      if (gone) void Promise.resolve().then(() => alive && setConfirming(false));
    },
  );
  /** A prize that nobody could confirm: the words go once it is settled. */
  const notice = createMemo(() => {
    const said = message();
    if (!said) return "";
    const { text, open } = said;
    return !open || card()?.creditIds.some((id) => open.includes(id)) ? text : "";
  });
  const activity = createMemo(() => activityViews(known(), props.drawings, locale()));
  return (
    <div
      role="group"
      aria-label="Pool winnings"
      {...attrs()}
      class="mx-auto mt-5 flex w-full max-w-[640px] flex-col gap-5"
    >
      <Show when={failed()}>
        <Type role="alert">{t("winningsUnavailable")}</Type>
        <Button variant="outline" onClick={() => void load()}>
          {t("tryAgain")}
        </Button>
      </Show>
      <Show when={card()}>
        {(prizes) => (
          <Card class="flex items-center gap-3 p-4">
            <RowIcon kind="prize" />
            <div class="flex min-w-0 flex-1 flex-col">
              <Type variant="body-strong">{t("youWon", { amount: prizes().amount })}</Type>
              <Show when={prizes().line}>
                <Type
                  variant="caption"
                  class={cn("text-sm", prizes().ending && "text-warning")}
                >
                  <bdi>{prizes().line}</bdi>
                </Type>
              </Show>
            </div>
            {/* The word keeps its room under the spinner, so nothing moves. */}
            <Button
              class="relative h-11 shrink-0"
              aria-label={t("claim")}
              aria-busy={busy() ? "true" : undefined}
              disabled={props.disabled || busy()}
              onClick={() => setConfirming(true)}
            >
              <span class={busy() ? "invisible" : undefined}>{t("claim")}</span>
              <Show when={busy()}>
                <span class="absolute inset-0 grid place-items-center">
                  <Spinner class="size-5" decorative />
                </span>
              </Show>
            </Button>
          </Card>
        )}
      </Show>
      <Show when={notice().length > 0}>
        <Type role="alert" class="text-destructive-text">
          {notice()}
        </Type>
      </Show>
      <Show when={activity().length > 0}>
        <section class="flex flex-col gap-1">
          <Type as="h2" variant="caption" class="text-sm">
            {t("activity")}
          </Type>
          <ul class="flex flex-col">
            <For each={activity()}>
              {(view) => <ActivityRow view={view} onMore={() => setMore(view)} />}
            </For>
          </ul>
        </section>
      </Show>
      {/* It names what can be claimed now, and goes when nothing can. */}
      <Show when={confirming() && card()}>
        {(prizes) => (
          <Sheet
            dir={attrs().dir}
            title={t("claimTitle", { amount: prizes().amount })}
            line={t("claimPaysTo", { name: props.walletLabel })}
            onClose={() => setConfirming(false)}
          >
            <Button
              class="h-12 w-full"
              disabled={props.disabled || busy()}
              onClick={() => {
                const { creditIds } = prizes();
                setConfirming(false);
                void claim(creditIds, false);
              }}
            >
              {t("claim")}
            </Button>
            <Button
              variant="outline"
              class="h-12 w-full"
              onClick={() => setConfirming(false)}
            >
              {t("cancel")}
            </Button>
          </Sheet>
        )}
      </Show>
      <Show when={more()}>
        {(view) => (
          <Sheet
            dir={attrs().dir}
            mark={view().state === "cannotClaim" ? "recoverable" : "uncertain"}
            title={view().line}
            line={view().more!}
            onClose={() => setMore(undefined)}
          >
            <Button
              variant="outline"
              class="h-12 w-full"
              onClick={() => setMore(undefined)}
            >
              {t("close")}
            </Button>
          </Sheet>
        )}
      </Show>
    </div>
  );
}

function Sheet(props: {
  dir?: "ltr" | "rtl";
  mark?: "recoverable" | "uncertain";
  title: string;
  line: string;
  onClose: () => void;
  children: JSX.Element;
}) {
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <ModalContent
        mobileSide="bottom"
        hideCloseButtonOnMobile
        dir={props.dir}
        class="flex w-full flex-col gap-5 px-5 pb-6 pt-4 md:max-w-[480px] md:p-6"
      >
        <div aria-hidden="true" class="mx-auto h-1 w-12 shrink-0 rounded-full bg-muted md:hidden" />
        {/* With a mark, the room of a state of the human check (human-check.tsx). */}
        <div class={props.mark ? "flex min-h-44 flex-col items-center justify-center gap-4" : "contents"}>
          <Show when={props.mark}>{(mark) => <StatusGlyph kind={mark()} size="page" />}</Show>
          <ModalHeader class="gap-1.5 space-y-0 pe-0 text-center md:px-8">
            <ModalTitle>{props.title}</ModalTitle>
            <ModalDescription>{props.line}</ModalDescription>
          </ModalHeader>
        </div>
        <div class="flex w-full flex-col gap-2">{props.children}</div>
      </ModalContent>
    </Modal>
  );
}
