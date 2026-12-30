// Planned, after free names work. Selling names, after Paper Names/Store
// (a2RBS): buying with a token, the names for sale and three kinds of auction.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, IconPlus, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { PageActions } from "../management/page-actions.tsx";
import { AmountInput, ChoiceRow, Group, Lines, NameField, Row, Rows, SheetMessage, focusSheet } from "./names-parts.tsx";

export interface NameForSale {
  readonly name: string;
  readonly price: string;
  /** Such as "Auction, 2 days left". */
  readonly detail?: string;
}

/** Money that could not be sent back by itself. It stays here until it is collected. */
function Refund(props: { amount?: string; disabled?: boolean; onCollect?: () => void }) {
  return (
    <Show when={props.amount}>
      {(amount) => <Rows><Row label="Refund available" detail={amount()}
        right={<Button size="sm" variant="outline" disabled={props.disabled} onClick={() => props.onCollect?.()}>Collect</Button>} /></Rows>}
    </Show>
  );
}

export function NamesForSale(props: {
  names: readonly NameForSale[];
  /** From any auction on this community's TLDs. */
  refund?: string;
  refundDisabled?: boolean;
  onRefund?: () => void;
  onOpen: (name: string) => void;
}) {
  const [search, setSearch] = createSignal("");
  const found = () => props.names.filter((item) => item.name.includes(search().trim().toLowerCase()));
  return (
    <>
      <Refund amount={props.refund} disabled={props.refundDisabled} onCollect={props.onRefund} />
      <NameField label="Search names" placeholder="Search names" value={search()} onInput={setSearch} />
      <Group label="For sale">
        <Rows label="Names for sale">
          <For each={found()}>
            {(item) => <Row label={item.name} detail={item.detail} value={item.price} onOpen={() => props.onOpen(item.name)} />}
          </For>
        </Rows>
      </Group>
    </>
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
    <>
      <Lines lines={props.facts} />
      <Group label="Pay on MegaETH">
        <Rows label="Pay with">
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
                    <span class="font-medium">{token.amount}</span>
                    <span class="text-sm text-muted-foreground">{token.enough ? token.worth : "Not enough"}</span>
                  </span>
                }
                onChoose={() => props.onChoose(token.symbol)}
              />
            )}
          </For>
        </Rows>
      </Group>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" disabled={!ready()} onClick={() => props.onBuy()}>Buy</Button>
      </PageActions>
    </>
  );
}

/** One page for every kind of auction. The facts always say when money comes back. */
export function NameAuction(props: {
  amount: string;
  caption: string;
  facts: readonly (readonly [string, string])[];
  /** This member's last bid came back. */
  outbid?: string;
  /** Once it has ended: what it means for this member. */
  result?: { readonly label: string; readonly detail: string };
  /** Only where this member was outbid. */
  refund?: string;
  refundDisabled?: boolean;
  onRefund?: () => void;
  /** None once it has ended, except for whoever won. */
  action?: "Bid" | "Buy" | "Get name" | "Get refund" | "Handles" | "Cancel auction";
  /** The money is not enough, or an earlier press is still running. */
  disabled?: boolean;
  onAction?: () => void;
}) {
  return (
    <>
      <div class="flex flex-col items-center gap-1 py-10 text-center">
        <p class="text-5xl font-semibold leading-[56px] tracking-[-0.025em]">{props.amount}</p>
        <p class="text-muted-foreground">{props.caption}</p>
      </div>
      <Show when={props.outbid}>
        {(line) => <div role="status"><Rows><Row label="You were outbid" detail={line()} /></Rows></div>}
      </Show>
      <Show when={props.result}>
        {(result) => <div role="status"><Rows><Row label={result().label} detail={result().detail} /></Rows></div>}
      </Show>
      <Refund amount={props.refund} disabled={props.refundDisabled} onCollect={props.onRefund} />
      <Lines lines={props.facts} />
      <Show when={props.action}>
        {(action) => (
          <PageActions>
            <Button size="lg" variant={action() === "Cancel auction" ? "outline" : undefined} class="w-full md:w-auto md:px-7"
              disabled={props.disabled} onClick={() => props.onAction?.()}>{action()}</Button>
          </PageActions>
        )}
      </Show>
    </>
  );
}

const BUYING = {
  waiting: { kind: "waiting", title: "Buying…" },
  done: { kind: "done", line: "It’s yours." },
  late: { kind: "failed", title: "Too late", line: "Someone else bought it. You paid nothing." },
  failed: { kind: "failed", title: "Couldn’t buy", line: "You paid nothing." },
} as const;

/** After Buy: waiting, bought, somebody was faster, or it failed. */
export function BuyingSheet(props: {
  open: boolean;
  name: string;
  phase: keyof typeof BUYING;
  /** Stories only. */
  forceMobile?: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const now = (): { kind: "waiting" | "done" | "failed"; title?: string; line?: string } => BUYING[props.phase];
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet}
        class="flex min-h-[252px] w-full max-w-[440px] flex-col justify-center px-5 py-8 outline-none max-md:max-w-none">
        <SheetMessage kind={now().kind} title={now().title ?? props.name} line={now().line ?? props.name}
          onRetry={props.phase === "failed" ? () => props.onRetry() : undefined} onClose={() => props.onClose()} />
      </ModalContent>
    </Modal>
  );
}

/** The moderator's auctions on one TLD. */
export function AuctionList(props: { auctions: readonly NameForSale[]; onOpen: (name: string) => void; onAdd: () => void }) {
  return (
    <Rows label="Auctions">
      <For each={props.auctions}>
        {(item) => <Row label={item.name} detail={item.detail} value={item.price} onOpen={() => props.onOpen(item.name)} />}
      </For>
      <Row label="New auction" left={<IconPlus class="mx-0.5 size-5 shrink-0" />} noArrow onOpen={() => props.onAdd()} />
    </Rows>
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
  const ready = () => Number(bid()) >= props.least && Number(bid()) <= props.most;
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile class="flex w-full max-w-[440px] flex-col gap-5 px-5 py-8 max-md:max-w-none">
        <ModalTitle class="text-start text-xl font-semibold leading-7">Bid on <bdi>{props.name}</bdi></ModalTitle>
        <form class="flex flex-col gap-5" onSubmit={(event) => { event.preventDefault(); if (ready()) props.onBid(bid()); }}>
          <div class="flex flex-col gap-1.5">
            <Rows framed>
              <Row label="Amount" detail={`${props.available} available`} right={<AmountInput label="Amount, USDm" dollar value={bid()} onInput={setBid} />} />
            </Rows>
            <p class="text-muted-foreground">At least ${props.least}.</p>
          </div>
          <Button size="lg" type="submit" class="w-full" disabled={!ready()}>Bid</Button>
        </form>
      </ModalContent>
    </Modal>
  );
}

export type AuctionKind = "highest" | "drops" | "sealed";
const KINDS: readonly { kind: AuctionKind; label: string; detail: string }[] = [
  { kind: "highest", label: "Highest bid wins", detail: "Others get their money back right away" },
  { kind: "drops", label: "Price drops until sold", detail: "The first to buy gets it" },
  { kind: "sealed", label: "Sealed bids", detail: "Others get their money back at the end" },
];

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
  const ready = () => !props.problem && label().trim() && Number(start()) > 0 && Number(days()) > 0
    && (kind() !== "drops" || (Number(lowest()) > 0 && Number(lowest()) <= Number(start())));
  const [days, setDays] = createSignal("7");
  return (
    <>
      <div class="flex flex-col gap-1.5">
        <span aria-hidden="true" class="font-medium">Username</span>
        <NameField label="Username" placeholder="name" value={label()} tld={props.tld} invalid={!!props.problem} describedBy={props.problem ? id : undefined}
          onInput={(next) => { setLabel(next); props.onLabel?.(next); }} />
        <Show when={props.problem}>{(line) => <p id={id} role="alert" class="text-destructive-text">{line()}</p>}</Show>
      </div>
      <Show when={kinds().length > 1}>
        <Group label="Type">
          <Rows label="Type">
            <For each={kinds()}>
              {(item) => (
                <ChoiceRow group={group} label={item.label} detail={item.detail} checked={item.kind === kind()}
                  onChoose={() => setKind(item.kind)} />
              )}
            </For>
          </Rows>
        </Group>
      </Show>
      <Group label="In $USDm">
        <Rows>
          <Row label="Starts at" right={<AmountInput label="Starts at, USDm" dollar value={start()} onInput={setStart} />} />
          <Show when={kind() === "drops"}>
            <Row label="Lowest price" right={<AmountInput label="Lowest price, USDm" dollar value={lowest()} onInput={setLowest} />} />
          </Show>
        </Rows>
      </Group>
      <Rows>
        <Row label="Days" right={<AmountInput label="Days" value={days()} onInput={setDays} />} />
      </Rows>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" disabled={!ready()} onClick={() => props.onStart({ kind: kind(), label: label().trim(), start: start(), days: days(), ...(kind() === "drops" ? { lowest: lowest() } : {}) })}>Start</Button>
      </PageActions>
    </>
  );
}
