// Planned, after free names work. Selling names, after Paper Names/Store
// (a2RBS): buying with a token, the names for sale and three kinds of auction.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { PageActions } from "../management/page-actions.tsx";
import { AmountInput, ChoiceRow, Group, Lines, NameField, Row, Rows } from "./names-parts.tsx";

export interface NameForSale {
  readonly name: string;
  readonly price: string;
  /** Such as "Auction, 2 days left". */
  readonly detail?: string;
}

export function NamesForSale(props: {
  tld: string;
  tlds: readonly string[];
  names: readonly NameForSale[];
  onTld: (tld: string) => void;
  onOpen: (name: string) => void;
}) {
  const [search, setSearch] = createSignal("");
  const found = () => props.names.filter((item) => item.name.includes(search().trim().toLowerCase()));
  return (
    <>
      <NameField label="Name" placeholder="name" value={search()} tld={props.tld} tlds={props.tlds}
        onInput={setSearch} onTld={(tld) => props.onTld(tld)} />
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
  readonly symbol: string;
  readonly name: string;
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
  return (
    <>
      <Lines lines={props.facts} />
      <Group label="Pay with">
        <Rows label="Pay with">
          <For each={props.tokens}>
            {(token) => (
              <ChoiceRow
                group={group}
                label={token.symbol}
                detail={token.name}
                checked={token.symbol === props.chosen}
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
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onBuy()}>Buy</Button>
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
  action: "Bid" | "Buy";
  onAction: () => void;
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
      <Lines lines={props.facts} />
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onAction()}>{props.action}</Button>
      </PageActions>
    </>
  );
}

export function BidSheet(props: {
  open: boolean;
  name: string;
  least: number;
  available: string;
  /** Stories only. */
  forceMobile?: boolean;
  onBid: (amount: string) => void;
  onClose: () => void;
}) {
  const [bid, setBid] = createSignal("");
  const ready = () => Number(bid()) >= props.least;
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile class="flex w-full max-w-[440px] flex-col gap-5 px-5 py-8 max-md:max-w-none">
        <ModalTitle class="text-start text-xl font-semibold leading-7">Bid on <bdi>{props.name}</bdi></ModalTitle>
        <form class="flex flex-col gap-5" onSubmit={(event) => { event.preventDefault(); if (ready()) props.onBid(bid()); }}>
          <div class="flex flex-col gap-1.5">
            <span class="flex items-center justify-between gap-3">
              <span aria-hidden="true" class="font-medium">Amount</span>
              <span class="text-sm text-muted-foreground">{props.available} available</span>
            </span>
            <AmountInput wide label="Amount, USDm" unit="USDm" value={bid()} onInput={setBid} />
            <p class="text-muted-foreground">At least {props.least} USDm.</p>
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

/** The moderator starts an auction for one name. */
export function NewAuction(props: { tld: string; label: string; onStart: (kind: AuctionKind) => void }) {
  const group = createUniqueId();
  const [label, setLabel] = createSignal(untrack(() => props.label));
  const [kind, setKind] = createSignal<AuctionKind>("highest");
  const [start, setStart] = createSignal("20");
  const [days, setDays] = createSignal("7");
  return (
    <>
      <div class="flex flex-col gap-1.5">
        <span aria-hidden="true" class="font-medium">Username</span>
        <NameField label="Username" placeholder="name" value={label()} tld={props.tld} onInput={setLabel} />
      </div>
      <Group label="Type">
        <Rows label="Type">
          <For each={KINDS}>
            {(item) => (
              <ChoiceRow group={group} label={item.label} detail={item.detail} checked={item.kind === kind()}
                onChoose={() => setKind(item.kind)} />
            )}
          </For>
        </Rows>
      </Group>
      <Rows>
        <Row label="Starts at" right={<AmountInput label="Starts at, USDm" unit="USDm" value={start()} onInput={setStart} />} />
        <Row label="Runs for" right={<AmountInput label="Runs for, days" unit="days" value={days()} onInput={setDays} />} />
      </Rows>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" disabled={!label().trim()} onClick={() => props.onStart(kind())}>Start</Button>
      </PageActions>
    </>
  );
}
