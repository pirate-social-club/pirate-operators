// Community coin setup pages. Reference: Paper board a2E8K (Flows/Rewards/Coin).
// Planned display components: nothing in setup imports them yet.
import { Show, createUniqueId } from "solid-js";
import {
  Button,
  IconCamera,
  Skeleton,
  Switch,
  cn,
} from "../design-system.ts";
import coinAddressQrUrl from "./coin-address-qr.svg";
import harborCoinUrl from "./coin-harbor.svg";
import { ApprovalSummary } from "./setup-pages.tsx";
import {
  CopyButton,
  SetupAction,
  SetupField,
  SetupHeading,
  SetupShell,
  createClipboardCopy,
  type RailStep,
} from "./setup-shell.tsx";
import { StateText } from "./setup-states.tsx";

export const COIN_SETUP_STEPS: readonly RailStep[] = [
  "name",
  "storage",
  "addresses",
  "usernames",
  "speech",
  "telegram",
  "coin",
  "approve",
];

function shortAddress(address: string): string {
  return address.length <= 16
    ? address
    : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function CoinPicture(props: {
  src?: string;
  symbol: string;
  size: "md" | "lg";
}) {
  const sizeClass = () => (props.size === "lg" ? "size-20 text-2xl" : "size-11 text-sm");
  const initials = () => (props.symbol.trim() || "C").slice(0, 2).toUpperCase();
  return (
    <span
      class={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-border-soft bg-secondary font-bold text-foreground",
        sizeClass(),
      )}
    >
      <Show when={props.src} fallback={<span aria-hidden="true">{initials()}</span>}>
        {(src) => <img alt="" class="size-full object-cover" src={src()} />}
      </Show>
    </span>
  );
}

export const YOUR_COIN_ERRORS = {
  nameEmpty: "Enter a name.",
  symbolInvalid: "2 to 10 letters or numbers.",
} as const;

export interface YourCoinPageProps {
  name: string;
  symbol: string;
  pictureSrc?: string;
  nameError?: "empty";
  symbolError?: "invalid";
  onNameInput?: (value: string) => void;
  onSymbolInput?: (value: string) => void;
  onChoosePicture?: (file: File) => void;
  onBack?: () => void;
  onSkip?: () => void;
  onContinue?: () => void;
}

export function YourCoinPage(props: YourCoinPageProps) {
  let fileInput: HTMLInputElement | undefined;
  return (
    <SetupShell step="coin">
      <SetupHeading
        line="Name and symbol can’t be changed later."
        onBack={props.onBack}
        title="Your coin"
      />
      <div class="self-start">
        <button
          aria-label="Choose a picture"
          class="relative block cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          onClick={() => fileInput?.click()}
          type="button"
        >
          <CoinPicture size="lg" src={props.pictureSrc ?? harborCoinUrl} symbol={props.symbol} />
          <span
            aria-hidden="true"
            class="absolute -bottom-0.5 -end-0.5 grid size-7 place-items-center rounded-full border-2 border-background bg-secondary text-foreground"
          >
            <IconCamera class="size-4" />
          </span>
        </button>
        <input
          accept="image/jpeg,image/png,image/webp"
          aria-label="Upload coin picture"
          class="sr-only"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) props.onChoosePicture?.(file);
          }}
          ref={(el) => {
            fileInput = el;
          }}
          tabindex={-1}
          type="file"
        />
      </div>
      <SetupField
        error={props.nameError === "empty" ? YOUR_COIN_ERRORS.nameEmpty : undefined}
        label="Name"
        onInput={props.onNameInput}
        value={props.name}
      />
      <SetupField
        error={props.symbolError === "invalid" ? YOUR_COIN_ERRORS.symbolInvalid : undefined}
        label="Symbol"
        onInput={(value) => props.onSymbolInput?.(value.toUpperCase())}
        value={props.symbol}
      />
      <div class="flex justify-end gap-3 pt-2">
        <Button onClick={props.onSkip} size="lg" type="button" variant="outline">
          Skip
        </Button>
        <Button class="px-7" onClick={props.onContinue} size="lg" type="button">
          Continue
        </Button>
      </div>
    </SetupShell>
  );
}

export const DAILY_REWARDS_ERRORS = {
  amount: "Check the amount.",
  perDay: "Check the coins a day.",
} as const;

export interface DailyRewardsPageProps {
  symbol: string;
  pictureSrc?: string;
  dollars: string;
  perDay: string;
  streakBonus: boolean;
  /** Headline in the estimate card, e.g. "50 million $HARBOR". */
  estimateCoins?: string;
  /** Subline in the estimate card, e.g. "Lasts 100 daily members about 6 months". */
  estimateDuration?: string;
  estimateLoading?: boolean;
  error?: keyof typeof DAILY_REWARDS_ERRORS;
  onDollarsInput?: (value: string) => void;
  onPerDayInput?: (value: string) => void;
  onStreakBonusChange?: (checked: boolean) => void;
  onBack?: () => void;
  onSkip?: () => void;
  onContinue?: () => void;
}

export function DailyRewardsPage(props: DailyRewardsPageProps) {
  const id = createUniqueId();
  const dollarsId = `${id}-dollars`;
  const perDayId = `${id}-per-day`;
  return (
    <SetupShell step="coin">
      <SetupHeading
        line="Earned with Study, Karaoke or Dance."
        onBack={props.onBack}
        title="Daily rewards"
      />
      <div class="flex flex-col divide-y divide-border-soft rounded-2xl border border-border">
        <div class="flex min-h-16 items-center gap-3 px-4 py-3">
          <label class="min-w-0 flex-1 font-medium text-foreground" for={dollarsId}>
            You put in
          </label>
          <input
            aria-invalid={props.error === "amount" ? "true" : undefined}
            autocomplete="off"
            class={cn(
              "h-10 w-28 rounded-lg border bg-background px-3 text-end text-base tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              props.error === "amount" ? "border-destructive" : "border-input",
            )}
            id={dollarsId}
            inputmode="decimal"
            onInput={(event) => props.onDollarsInput?.(event.currentTarget.value)}
            type="text"
            value={props.dollars}
          />
        </div>
        <div class="flex min-h-16 items-center gap-3 px-4 py-3">
          <div class="flex min-w-0 flex-1 flex-col">
            <label class="font-medium text-foreground" for={perDayId}>
              Coins a day
            </label>
            <span class="text-sm leading-5 text-muted-foreground">For each member</span>
          </div>
          <input
            aria-invalid={props.error === "perDay" ? "true" : undefined}
            autocomplete="off"
            class={cn(
              "h-10 w-28 rounded-lg border bg-background px-3 text-end text-base tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              props.error === "perDay" ? "border-destructive" : "border-input",
            )}
            id={perDayId}
            inputmode="numeric"
            onInput={(event) => props.onPerDayInput?.(event.currentTarget.value)}
            type="text"
            value={props.perDay}
          />
        </div>
        <div class="flex min-h-16 items-center gap-3 px-4 py-3">
          <div class="flex min-w-0 flex-1 flex-col">
            <span class="font-medium text-foreground">Streak bonus</span>
            <span class="text-sm leading-5 text-muted-foreground">Up to double, plus bonuses</span>
          </div>
          <Switch
            aria-label="Streak bonus"
            checked={props.streakBonus}
            onChange={(checked) => props.onStreakBonusChange?.(checked)}
          />
        </div>
      </div>

      <Show when={props.error}>
        {(error) => (
          <p class="text-sm leading-5 text-destructive-text" role="alert">
            {DAILY_REWARDS_ERRORS[error()]}
          </p>
        )}
      </Show>

      <Show when={props.estimateLoading || props.estimateCoins}>
        <div
          aria-busy={props.estimateLoading ? "true" : undefined}
          class="flex items-center gap-4 rounded-xl bg-card p-4"
          role="status"
        >
          <CoinPicture size="md" src={props.pictureSrc ?? harborCoinUrl} symbol={props.symbol} />
          <div class="flex min-w-0 flex-1 flex-col">
            <Show
              when={!props.estimateLoading}
              fallback={
                <>
                  <span class="sr-only">Estimating rewards…</span>
                  <Skeleton class="h-6 w-40 rounded-md" />
                  <Skeleton class="mt-1.5 h-4 w-56 max-w-full rounded-md" />
                </>
              }
            >
              <span class="text-lg font-semibold leading-[26px] text-foreground">
                {props.estimateCoins}
              </span>
              <Show when={props.estimateDuration}>
                {(duration) => (
                  <span class="text-sm leading-5 text-muted-foreground">{duration()}</span>
                )}
              </Show>
            </Show>
          </div>
        </div>
      </Show>

      <div class="flex justify-end gap-3 pt-2">
        <Button onClick={props.onSkip} size="lg" type="button" variant="outline">
          Skip
        </Button>
        <Button class="px-7" onClick={props.onContinue} size="lg" type="button">
          Continue
        </Button>
      </div>
    </SetupShell>
  );
}

export interface AddMoneyPageProps {
  /** Whole dollars still needed, e.g. 51 or 31. */
  missingDollars: number;
  /** Full wallet address. */
  address: string;
  /** Formatted current wallet balance, e.g. "$0.00" or "$20.00". */
  inWallet: string;
  /** True when the wallet opens its own deposit page; false shows "Copy address". */
  canAddMoney?: boolean;
  /** Step progress count, e.g. "5 of 5". */
  count?: string;
  qrSrc?: string;
  onBack?: () => void;
  onSkip?: () => void;
  onAddMoney?: () => void;
}

export function AddMoneyPage(props: AddMoneyPageProps) {
  const { status, copy } = createClipboardCopy(() => props.address);
  return (
    <SetupShell step="approve">
      <SetupHeading
        count={props.count ?? "5 of 5"}
        line="USDm or ETH on MegaETH, fees included."
        onBack={props.onBack}
        title={`Add $${props.missingDollars.toLocaleString("en")}`}
      />
      <div class="self-center overflow-hidden rounded-xl bg-white">
        <img
          alt="Your address as a QR code"
          class="block size-44"
          src={props.qrSrc ?? coinAddressQrUrl}
        />
      </div>
      <div class="flex flex-col divide-y divide-border-soft rounded-2xl border border-border">
        <div class="flex min-h-16 items-center gap-3 px-4 py-3">
          <span class="min-w-0 flex-1 font-medium text-foreground">Your address</span>
          <div class="flex items-center gap-1">
            <span class="text-base tabular-nums text-muted-foreground" title={props.address}>
              {shortAddress(props.address)}
            </span>
            <CopyButton label="address" value={props.address} />
          </div>
        </div>
        <div class="flex min-h-16 items-center gap-3 px-4 py-3">
          <span class="min-w-0 flex-1 font-medium text-foreground">In your wallet</span>
          <span class="text-base tabular-nums text-muted-foreground">{props.inWallet}</span>
        </div>
      </div>
      <div class="flex justify-end gap-3 pt-2">
        <Button onClick={props.onSkip} size="lg" type="button" variant="outline">
          Skip
        </Button>
        <Show
          when={props.canAddMoney !== false}
          fallback={
            <Button class="px-7" onClick={() => void copy()} size="lg" type="button">
              {status() === "copied" ? "Copied" : "Copy address"}
            </Button>
          }
        >
          <Button class="px-7" onClick={props.onAddMoney} size="lg" type="button">
            Add money
          </Button>
        </Show>
      </div>
    </SetupShell>
  );
}

export const CREATE_COIN_ERRORS = {
  "not-approved": "Not approved.",
  "price-changed": "The price changed.",
  failed: "That didn’t work. Try again.",
} as const;

export interface CreateCoinApprovalPageProps {
  name: string;
  symbol: string;
  rewardsLabel: string;
  putInLabel: string;
  feeLabel: string;
  count?: string;
  approving?: boolean;
  error?: keyof typeof CREATE_COIN_ERRORS;
  onBack?: () => void;
  onApprove?: () => void;
}

export function CreateCoinApprovalPage(props: CreateCoinApprovalPageProps) {
  return (
    <SetupShell step="approve">
      <SetupHeading
        count={props.count ?? "5 of 5"}
        error={props.error ? CREATE_COIN_ERRORS[props.error] : undefined}
        line="Creates the coin and buys the rewards."
        onBack={props.onBack}
        title="Create your coin"
      />
      <ApprovalSummary
        rows={[
          { label: "Coin", value: `${props.name} · $${props.symbol}` },
          { label: "Rewards", value: props.rewardsLabel },
          { label: "You put in", value: props.putInLabel },
          { label: "Fee", value: props.feeLabel },
        ]}
      />
      <SetupAction
        label={props.approving ? "One moment" : "Approve"}
        loading={props.approving}
        onClick={props.onApprove}
      />
    </SetupShell>
  );
}

export interface CoinLivePageProps {
  symbol: string;
  coinsLabel: string;
  pictureSrc?: string;
  onDone?: () => void;
}

/** Not drawn in Paper; follows the finished page of setup (`StatusPage kind="live"`). */
export function CoinLivePage(props: CoinLivePageProps) {
  return (
    <SetupShell>
      <section class="flex flex-col items-center gap-5" role="status">
        <CoinPicture size="lg" src={props.pictureSrc ?? harborCoinUrl} symbol={props.symbol} />
        <StateText
          line={`${props.coinsLabel} coins for your members`}
          title={`${props.symbol} is live`}
        />
        <div class="flex justify-center pt-2">
          <Button class="px-7" onClick={props.onDone} size="lg" type="button">
            Done
          </Button>
        </div>
      </section>
    </SetupShell>
  );
}
