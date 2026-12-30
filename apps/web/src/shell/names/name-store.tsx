// Planned, after free names work. Selling names, after Paper Names/Store
// (a2RBS): buying with a token, the names for sale and three kinds of auction.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, IconPlus, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { PageActions } from "../management/page-actions.tsx";
import { nameText } from "./names-locale.ts";
import { tokenAmount } from "./names-model.ts";
import { storeText, storeValue } from "./name-store-locale.ts";
import { AmountInput, ChoiceRow, Group, Lines, NameField, Row, Rows, SheetMessage, focusSheet } from "./names-parts.tsx";

const language = () => liveStatusLocaleAttrs(liveStatusLocale());

export interface NameForSale {
  readonly name: string;
  readonly price: string;
  /** Such as "Auction, 2 days left". */
  readonly detail?: string;
}

/** The shortened wallet identifier and its full pending refund balance across auctions. */
interface WalletRefund {
  readonly wallet: string;
  readonly total: string;
}

function Refund(props: { refund?: WalletRefund; disabled?: boolean; onCollect?: () => void }) {
  return (
    <Show when={props.refund}>
      {(refund) => (
        <Rows>
          <Row label={storeText("refundWallet", { wallet: refund().wallet })}
            detail={storeText("refundTotal", { amount: refund().total })}
            right={
              <Button size="sm" variant="outline" disabled={props.disabled} onClick={() => props.onCollect?.()}
                aria-label={storeText("collectAll", { wallet: refund().wallet, amount: refund().total })}>
                {storeText("collect")}
              </Button>
            } />
        </Rows>
      )}
    </Show>
  );
}

export function NamesForSale(props: {
  names: readonly NameForSale[];
  /** Supply an exact lookup form when rows come from a paginated source. */
  searchForm?: JSX.Element;
  /** Independent of the listings and their history. */
  refund?: WalletRefund;
  refundDisabled?: boolean;
  onRefund?: () => void;
  onOpen: (name: string) => void;
}) {
  const [search, setSearch] = createSignal("");
  const found = () => props.names.filter((item) => item.name.includes(search().trim().toLowerCase()));
  return (
    <div {...language()} class="contents">
      <Refund refund={props.refund} disabled={props.refundDisabled} onCollect={props.onRefund} />
      {props.searchForm ?? <NameField label={storeText("searchNames")} placeholder={storeText("searchNames")} value={search()} onInput={setSearch} />}
      <Group label={storeText("forSale")}>
        {/* Reserve the chevron gutter so the whole price can wrap below the name. */}
        <div class="[&_button]:relative [&_button]:flex-wrap [&_button]:gap-y-1 [&_button]:pe-12
          [&_button>span]:max-w-full [&_button>span:first-child]:basis-auto [&_button>svg]:absolute [&_button>svg]:end-4">
          <Rows label={storeText("namesForSale")}>
            <For each={found()}>
              {(item) => <Row label={item.name} detail={item.detail}
                value={<bdi dir="ltr" class="[overflow-wrap:anywhere]">{item.price}</bdi>}
                onOpen={() => props.onOpen(item.name)} />}
            </For>
          </Rows>
        </div>
      </Group>
    </div>
  );
}

export interface PayToken {
  /** With its $, such as "$ETH". */
  readonly symbol: string;
  /** Such as "10% off". */
  readonly note?: string;
  readonly amount: string;
  /** What it is worth, such as "$25.00". */
  readonly worth: string;
  readonly enough: boolean;
  readonly icon: JSX.Element;
}

export function BuyName(props: {
  facts: readonly (readonly [string, string])[];
  tokens: readonly PayToken[];
  chosen: string;
  onChoose: (symbol: string) => void;
  onBuy: () => void;
}) {
  const group = createUniqueId();
  const ready = () => props.tokens.some((token) => token.symbol === props.chosen && token.enough);
  return (
    <div {...language()} class="contents">
      <Lines lines={props.facts} />
      <Group label={storeText("payOn", { network: "MegaETH" })}>
        <Rows label={storeText("payWith")}>
          <For each={props.tokens}>
            {(token) => (
              <ChoiceRow
                group={group}
                label={token.symbol}
                detail={token.note}
                checked={token.symbol === props.chosen && token.enough}
                disabled={!token.enough}
                left={<span class="size-10 shrink-0 overflow-hidden rounded-full">{token.icon}</span>}
                right={
                  <span class="flex shrink-0 flex-col text-end">
                    <span class="font-medium"><bdi dir="ltr">{token.amount}</bdi></span>
                    <span class="text-sm text-muted-foreground">{token.enough ? storeValue(token.worth) : nameText("notEnough")}</span>
                  </span>
                }
                onChoose={() => props.onChoose(token.symbol)}
              />
            )}
          </For>
        </Rows>
      </Group>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" disabled={!ready()} onClick={() => props.onBuy()}>{storeText("buy")}</Button>
      </PageActions>
    </div>
  );
}

const actions = {
  Bid: "bid", Buy: "buy", "Get name": "getName", "Get refund": "getRefund", "Cancel auction": "cancelAuction",
} as const;

function actionLabel(action: keyof typeof actions | "Handles"): string {
  return action === "Handles" ? nameText("handles") : storeText(actions[action]);
}

/** Facts, captions and results are supplied in the member's language. */
export function NameAuction(props: {
  amount: string;
  caption: string;
  facts: readonly (readonly [string, string])[];
  /** This member's last bid came back. */
  outbid?: string;
  /** Once it has ended: what it means for this member. */
  result?: { readonly label: string; readonly detail: string };
  /** Supply the wallet total only with evidence of a credit for this wallet on this auction. */
  refund?: WalletRefund;
  refundDisabled?: boolean;
  onRefund?: () => void;
  /** None once it has ended, except for whoever won. */
  action?: keyof typeof actions | "Handles";
  /** The money is not enough, or an earlier press is still running. */
  disabled?: boolean;
  onAction?: () => void;
}) {
  return (
    <div {...language()} class="contents">
      <div class="flex flex-col items-center gap-1 py-10 text-center">
        <p class="text-5xl font-semibold leading-[56px] tracking-[-0.025em]"><bdi>{storeValue(props.amount)}</bdi></p>
        <p class="text-muted-foreground">{props.caption}</p>
      </div>
      <Show when={props.outbid}>
        {(line) => <div role="status"><Rows><Row label={storeText("outbid")} detail={line()} /></Rows></div>}
      </Show>
      <Show when={props.result}>
        {(result) => <div role="status"><Rows><Row label={result().label} detail={result().detail} /></Rows></div>}
      </Show>
      <Refund refund={props.refund} disabled={props.refundDisabled} onCollect={props.onRefund} />
      <Lines lines={props.facts} />
      <Show when={props.action}>
        {(action) => (
          <PageActions>
            <Button size="lg" variant={action() === "Cancel auction" ? "outline" : undefined} class="w-full md:w-auto md:px-7"
              disabled={props.disabled} onClick={() => props.onAction?.()}>{actionLabel(action())}</Button>
          </PageActions>
        )}
      </Show>
    </div>
  );
}

type BuyingPhase = "waiting" | "done" | "late" | "failed";

function receipt(phase: BuyingPhase, name: string) {
  switch (phase) {
    case "waiting": return { kind: "waiting", title: storeText("buying"), line: name } as const;
    case "done": return { kind: "done", title: name, line: storeText("purchased") } as const;
    case "late": return { kind: "failed", title: storeText("tooLate"), line: storeText("boughtByAnother") } as const;
    case "failed": return { kind: "failed", title: storeText("buyFailed"), line: name } as const;
  }
}

/** After Buy: waiting, bought, somebody was faster, or it failed. */
export function BuyingSheet(props: {
  open: boolean;
  name: string;
  phase: BuyingPhase;
  /** Stories only. */
  forceMobile?: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const now = () => receipt(props.phase, props.name);
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent {...language()} mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet}
        class="flex min-h-[252px] w-full max-w-[440px] flex-col justify-center px-5 py-8 outline-none max-md:max-w-none">
        <SheetMessage kind={now().kind} title={now().title} line={now().line}
          onRetry={props.phase === "failed" ? () => props.onRetry() : undefined} onClose={() => props.onClose()} />
      </ModalContent>
    </Modal>
  );
}

/** The moderator's auctions on one TLD. */
export function AuctionList(props: { auctions: readonly NameForSale[]; onOpen: (name: string) => void; onAdd: () => void }) {
  return (
    <div {...language()} class="contents">
      <Rows label={storeText("auctions")}>
        <For each={props.auctions}>
          {(item) => <Row label={item.name} detail={item.detail} value={<bdi dir="ltr">{item.price}</bdi>} onOpen={() => props.onOpen(item.name)} />}
        </For>
        <Row label={storeText("newAuction")} left={<IconPlus class="mx-0.5 size-5 shrink-0" />} noArrow onOpen={() => props.onAdd()} />
      </Rows>
    </div>
  );
}

export function BidSheet(props: {
  open: boolean;
  name: string;
  least: number;
  /** The whole balance: more than this can't be bid. */
  most: number;
  available: string;
  /** Stories only. */
  forceMobile?: boolean;
  onBid: (amount: string) => void;
  onClose: () => void;
}) {
  const [bid, setBid] = createSignal("");
  const ready = () => {
    const value = tokenAmount(bid());
    const least = tokenAmount(String(props.least));
    const most = tokenAmount(String(props.most));
    return value !== null && least !== null && most !== null && value >= least && value <= most;
  };
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent {...language()} mobileSide="bottom" hideCloseButtonOnMobile class="flex w-full max-w-[440px] flex-col gap-5 px-5 py-8 max-md:max-w-none">
        <ModalTitle class="text-start text-xl font-semibold leading-7">{storeText("bidOn", { name: props.name })}</ModalTitle>
        <form class="flex flex-col gap-5" onSubmit={(event) => { event.preventDefault(); if (ready()) props.onBid(bid()); }}>
          <div class="flex flex-col gap-1.5">
            <Rows framed>
              <Row label={storeText("amount")} detail={storeText("available", { amount: props.available })} right={<AmountInput label={storeText("amountToken", { token: "USDm" })} dollar value={bid()} onInput={setBid} />} />
            </Rows>
            <p class="text-muted-foreground">{storeText("minimum", { amount: `$${props.least}` })}</p>
          </div>
          <Button size="lg" type="submit" class="w-full" disabled={!ready()}>{storeText("bid")}</Button>
        </form>
      </ModalContent>
    </Modal>
  );
}

export type AuctionKind = "highest" | "drops" | "sealed";
const KINDS = [
  { kind: "highest", label: "highestWins", detail: "refundMayNeedCollection" },
  { kind: "drops", label: "drops", detail: "firstBuyer" },
  { kind: "sealed", label: "sealed", detail: "hiddenBids" },
] as const;

export interface NewAuctionTerms {
  readonly kind: AuctionKind;
  readonly label: string;
  readonly start: string;
  /** Only where the price drops. */
  readonly lowest?: string;
  readonly days: string;
}

/** The moderator starts an auction for one name. */
export function NewAuction(props: {
  tld: string;
  label: string;
  kind?: AuctionKind;
  /** The kinds that can be started. With one there is nothing to choose. */
  kinds?: readonly AuctionKind[];
  /** Why this name can't be auctioned, such as "Reserved". */
  problem?: string;
  onLabel?: (label: string) => void;
  onStart: (auction: NewAuctionTerms) => void;
}) {
  const group = createUniqueId();
  const id = createUniqueId();
  const kinds = () => KINDS.filter((item) => !props.kinds || props.kinds.includes(item.kind));
  const [label, setLabel] = createSignal(untrack(() => props.label));
  const [kind, setKind] = createSignal<AuctionKind>(untrack(() => props.kind ?? props.kinds?.[0] ?? "highest"));
  const [start, setStart] = createSignal(untrack(() => (props.kind === "drops" ? "400" : "20")));
  const [lowest, setLowest] = createSignal("20");
  const ready = () => {
    const price = tokenAmount(start());
    const floor = tokenAmount(lowest());
    return !props.problem && label().trim() && price !== null && price > 0n && Number(days()) > 0
      && (kind() !== "drops" || (floor !== null && floor > 0n && floor <= price));
  };
  const [days, setDays] = createSignal("7");
  return (
    <div {...language()} class="contents">
      <div class="flex flex-col gap-1.5">
        <span aria-hidden="true" class="font-medium">{storeText("username")}</span>
        <NameField label={storeText("username")} placeholder={storeText("namePlaceholder")} value={label()} tld={props.tld} invalid={!!props.problem} describedBy={props.problem ? id : undefined}
          onInput={(next) => { setLabel(next); props.onLabel?.(next); }} />
        <Show when={props.problem}>{(line) => <p id={id} role="alert" class="text-destructive-text">{line()}</p>}</Show>
      </div>
      <Show when={kinds().length > 1}>
        <Group label={storeText("type")}>
          <Rows label={storeText("type")}>
            <For each={kinds()}>
              {(item) => (
                <ChoiceRow group={group} label={storeText(item.label)} detail={storeText(item.detail)} checked={item.kind === kind()}
                  onChoose={() => setKind(item.kind)} />
              )}
            </For>
          </Rows>
        </Group>
      </Show>
      <Group label={storeText("inToken", { token: "$USDm" })}>
        <Rows>
          <Row label={storeText("startsAt")} right={<AmountInput label={storeText("startsAtToken", { token: "USDm" })} dollar value={start()} onInput={setStart} />} />
          <Show when={kind() === "drops"}>
            <Row label={storeText("lowestPrice")} right={<AmountInput label={storeText("lowestPriceToken", { token: "USDm" })} dollar value={lowest()} onInput={setLowest} />} />
          </Show>
        </Rows>
      </Group>
      <Rows>
        <Row label={storeText("days")} right={<AmountInput label={storeText("days")} value={days()} onInput={setDays} />} />
      </Rows>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" disabled={!ready()} onClick={() => props.onStart({ kind: kind(), label: label().trim(), start: start(), days: days(), ...(kind() === "drops" ? { lowest: lowest() } : {}) })}>{storeText("start")}</Button>
      </PageActions>
    </div>
  );
}
