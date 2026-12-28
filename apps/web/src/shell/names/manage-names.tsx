// Planned. Usernames in Manage, after Paper Names/Manage (a2QCW): one line for
// each TLD, and behind it its prices, single names, reserved names and records.
import { For, Show, createSignal, untrack } from "solid-js";
import {
  Button,
  FlatTabBar,
  FlatTabButton,
  IconButton,
  IconCheckCircle,
  IconCopy,
  IconPlus,
  IconWarningCircle,
  IconX,
  Modal,
  ModalContent,
  ModalTitle,
  Spinner,
  Switch,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { PageActions } from "../management/page-actions.tsx";
import {
  LENGTHS,
  priceProblem,
  type LengthPrices,
  type PricedName,
  type TldState,
  type UsernameTld,
} from "./names-model.ts";
import { AmountInput, Group, NameField, Row, Rows } from "./names-parts.tsx";

function TldMark(props: { state: TldState }) {
  return (
    <span class="grid size-6 shrink-0 place-items-center">
      <Show when={props.state === "working"}><IconCheckCircle class="size-5 text-success" /></Show>
      <Show when={props.state === "confirming"}><Spinner class="size-5" /></Show>
      <Show when={props.state === "not-working"}><IconWarningCircle class="size-5 text-warning" /></Show>
      <Show when={props.state === "off"}><span class="size-4 rounded-full border-2 border-muted-foreground" /></Show>
    </span>
  );
}

export function TldList(props: {
  tlds: readonly UsernameTld[];
  onOpen: (name: string) => void;
  onAdd: () => void;
}) {
  return (
    <Rows label="TLDs">
      <For each={props.tlds}>
        {(tld) => (
          <Row
            label={`.${tld.name}`}
            detail={tld.state === "confirming" ? "Confirming" : `${tld.claimed} claimed`}
            left={<TldMark state={tld.state} />}
            value={tld.state === "not-working" ? "Not working" : tld.state === "off" ? "Off" : undefined}
            valueTone={tld.state === "not-working" ? "warning" : undefined}
            onOpen={() => props.onOpen(tld.name)}
          />
        )}
      </For>
      <Row label="Add TLD" left={<IconPlus class="mx-0.5 size-5 shrink-0" />} noArrow onOpen={() => props.onAdd()} />
    </Rows>
  );
}

/** Before the community has a Handshake TLD. */
export function NoTld(props: { onAdd: () => void }) {
  return (
    <>
      <ErrorState page tone="recoverable" title="Add a Handshake TLD first"
        description="Usernames end in it, like nightowl.harbor." />
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onAdd()}>Add TLD</Button>
      </PageActions>
    </>
  );
}

export function TldPage(props: {
  tld: UsernameTld;
  price: string;
  single: number;
  reserved: number;
  /** Later, once names can be auctioned. */
  auctions?: number;
  onClaims: (on: boolean) => void;
  onPrice: () => void;
  onSingle: () => void;
  onReserved: () => void;
  onAuctions?: () => void;
  onRecords: () => void;
}) {
  const wrong = () => props.tld.state === "not-working";
  return (
    <>
      <Rows>
        <Row
          label="Members can claim"
          right={
            <Switch aria-label="Members can claim" checked={props.tld.state !== "off"}
              onChange={(on: boolean) => props.onClaims(on)} />
          }
        />
        <Row label="Claimed" value={String(props.tld.claimed)} />
      </Rows>
      <Rows>
        <Row label="Price" value={props.price} onOpen={() => props.onPrice()} />
        <Row label="Single names" value={String(props.single)} onOpen={() => props.onSingle()} />
        <Row label="Reserved names" value={String(props.reserved)} onOpen={() => props.onReserved()} />
        <Show when={props.auctions !== undefined}>
          <Row label="Auctions" value={String(props.auctions)} onOpen={() => props.onAuctions?.()} />
        </Show>
      </Rows>
      <Rows>
        <Row
          label="Handshake records"
          value={wrong() ? "Not working" : <IconCheckCircle aria-hidden="false" aria-label="Correct" role="img" class="size-5 text-success" />}
          valueTone={wrong() ? "warning" : undefined}
          onOpen={() => props.onRecords()}
        />
      </Rows>
    </>
  );
}

/** The fields themselves, so setup can show the same list. */
export function PriceFields(props: {
  prices: LengthPrices;
  currency: string;
  onPrice: (index: number, value: string) => void;
}) {
  const problem = () => priceProblem(props.prices);
  return (
    <Rows label={`Prices in ${props.currency}`}>
      <For each={LENGTHS}>
        {(length, index) => (
          <Row
            label={length}
            note={problem()?.index === index() ? problem()!.line : undefined}
            right={
              <AmountInput
                label={`${length}, ${props.currency}`}
                value={props.prices[index()] ?? ""}
                placeholder="Off"
                invalid={problem()?.index === index()}
                onInput={(value) => props.onPrice(index(), value)}
              />
            }
          />
        )}
      </For>
    </Rows>
  );
}

export function PricePage(props: {
  prices: LengthPrices;
  yearly: string;
  /** The community's own coin, once it has one. */
  coin?: { symbol: string; prices: LengthPrices; onePerMember: boolean; open?: boolean };
  onSave: (next: { prices: LengthPrices; yearly: string }) => void;
}) {
  const start = untrack(() => ({ prices: props.prices, yearly: props.yearly, coin: props.coin }));
  const [prices, setPrices] = createSignal<LengthPrices>(start.prices);
  const [yearly, setYearly] = createSignal(start.yearly);
  const [coinPrices, setCoinPrices] = createSignal<LengthPrices>(start.coin?.prices ?? []);
  const [once, setOnce] = createSignal(start.coin?.onePerMember ?? true);
  const [coinTab, setCoinTab] = createSignal(start.coin?.open ?? false);
  const put = (list: LengthPrices, index: number, value: string) =>
    list.map((price, at) => (at === index ? value : price));
  const blocked = () => priceProblem(prices()) !== null || (props.coin ? priceProblem(coinPrices()) !== null : false);
  const usdm = () => (
    <>
      <PriceFields prices={prices()} currency="USDm"
        onPrice={(index, value) => setPrices((now) => put(now, index, value))} />
      <Rows>
        <Row label="Every year after the first"
          right={<AmountInput label="Every year after the first, USDm" value={yearly()} onInput={setYearly} />} />
      </Rows>
    </>
  );
  return (
    <>
      <Show when={props.coin} fallback={<Group label="In USDm"><div class="flex flex-col gap-6">{usdm()}</div></Group>}>
        {(coin) => (
          <>
            <FlatTabBar columns={2}>
              <FlatTabButton active={!coinTab()} onClick={() => setCoinTab(false)}>USDm</FlatTabButton>
              <FlatTabButton active={coinTab()} onClick={() => setCoinTab(true)}>{coin().symbol}</FlatTabButton>
            </FlatTabBar>
            <Show when={coinTab()} fallback={usdm()}>
              <PriceFields prices={coinPrices()} currency={coin().symbol}
                onPrice={(index, value) => setCoinPrices((now) => put(now, index, value))} />
              <Rows>
                <Row label="One name per member"
                  right={<Switch aria-label="One name per member" checked={once()} onChange={setOnce} />} />
              </Rows>
            </Show>
          </>
        )}
      </Show>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" disabled={blocked()}
          onClick={() => props.onSave({ prices: prices(), yearly: yearly() })}>
          Save
        </Button>
      </PageActions>
    </>
  );
}

export function SingleNamesPage(props: {
  tld: string;
  names: readonly PricedName[];
  /** Stories only: open the sheet, and on a phone. */
  adding?: PricedName;
  forceMobile?: boolean;
  onSave: (names: readonly PricedName[]) => void;
}) {
  const start = untrack(() => ({ names: props.names, adding: props.adding }));
  const [names, setNames] = createSignal(start.names);
  const [draft, setDraft] = createSignal<PricedName | null>(start.adding ?? null);
  const ready = () => {
    const now = draft();
    return Boolean(now?.label.trim() && Number(now.price) > 0 && !names().some((item) => item.label === now.label.trim()));
  };
  const add = () => {
    const now = draft();
    if (!now || !ready()) return;
    setNames((list) => [...list, { ...now, label: now.label.trim() }]);
    setDraft(null);
  };
  return (
    <>
      <Rows label="Single names">
        <For each={names()} keyed={(item) => item.label}>
          {(item) => (
            <Row
              label={`${item().label}.${props.tld}`}
              right={
                <span class="flex shrink-0 items-center gap-1">
                  <AmountInput label={`Price of ${item().label}.${props.tld}`} value={item().price} unit="USDm"
                    onInput={(price) => setNames((list) => list.map((one) => one.label === item().label ? { ...one, price } : one))} />
                  <IconButton aria-label={`Remove ${item().label}.${props.tld}`} class="-me-2" variant="ghost"
                    onClick={() => setNames((list) => list.filter((one) => one.label !== item().label))}>
                    <IconX class="size-5 text-muted-foreground" />
                  </IconButton>
                </span>
              }
            />
          )}
        </For>
        <Row label="Add name" left={<IconPlus class="size-5 shrink-0" />} noArrow
          onOpen={() => setDraft({ label: "", price: "" })} />
      </Rows>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onSave(names())}>Save</Button>
      </PageActions>
      <Modal open={draft() !== null} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) setDraft(null); }}>
        <ModalContent mobileSide="bottom" hideCloseButtonOnMobile class="flex w-full max-w-[440px] flex-col gap-5 px-5 py-8 max-md:max-w-none">
          <ModalTitle class="text-start text-xl font-semibold leading-7">Add name</ModalTitle>
          <form class="flex flex-col gap-5" onSubmit={(event) => { event.preventDefault(); add(); }}>
            <div class="flex flex-col gap-1.5">
              <span aria-hidden="true" class="font-medium">Username</span>
              <NameField label="Username" value={draft()?.label ?? ""} tld={props.tld}
                onInput={(label) => setDraft((now) => ({ label, price: now?.price ?? "" }))} />
            </div>
            <div class="flex flex-col gap-1.5">
              <span aria-hidden="true" class="font-medium">First year</span>
              <AmountInput wide label="First year, USDm" unit="USDm" value={draft()?.price ?? ""}
                onInput={(price) => setDraft((now) => ({ label: now?.label ?? "", price }))} />
            </div>
            <Button size="lg" type="submit" class="w-full" disabled={!ready()}>Add</Button>
          </form>
        </ModalContent>
      </Modal>
    </>
  );
}

/** Names nobody can take. The community's own address is always one of them. */
export function ReservedNamesPage(props: {
  tld: string;
  own: string;
  names: readonly string[];
  onChange: (names: readonly string[]) => void;
}) {
  const [draft, setDraft] = createSignal("");
  const add = () => {
    const name = draft().trim().toLowerCase();
    if (!name || name === props.own || props.names.includes(name)) return;
    props.onChange([...props.names, name]);
    setDraft("");
  };
  return (
    <>
      <form class="flex flex-col gap-1.5" onSubmit={(event) => { event.preventDefault(); add(); }}>
        <span aria-hidden="true" class="font-medium">Username</span>
        <div class="flex items-center gap-3">
          <div class="min-w-0 flex-1">
            <NameField label="Username" placeholder="name" value={draft()} tld={props.tld} onInput={setDraft} />
          </div>
          <IconButton aria-label="Add reserved name" type="submit" variant="outline"><IconPlus class="size-5" /></IconButton>
        </div>
      </form>
      <Rows label="Reserved names">
        <Row label={`${props.own}.${props.tld}`} value="Your address" />
        <For each={props.names}>
          {(name) => (
            <Row label={`${name}.${props.tld}`} right={
              <IconButton aria-label={`Remove ${name}.${props.tld}`} class="-me-2" variant="ghost"
                onClick={() => props.onChange(props.names.filter((one) => one !== name))}>
                <IconX class="size-5 text-muted-foreground" />
              </IconButton>
            } />
          )}
        </For>
      </Rows>
    </>
  );
}

export interface TldRecord {
  readonly type: string;
  readonly value: string;
  readonly state: "ok" | "wrong";
}

export function RecordsPage(props: { records: readonly TldRecord[]; onCheck: () => void }) {
  const wrong = () => props.records.some((record) => record.state === "wrong");
  return (
    <>
      <Show when={wrong()}><p role="alert" class="text-destructive-text">The marked record is wrong.</p></Show>
      <Rows label="Handshake records">
        <For each={props.records}>
          {(record) => (
            <li class="flex items-center gap-3 py-2.5 ps-4 pe-2">
              <span class="w-14 shrink-0 text-sm text-muted-foreground">{record.type}</span>
              <span dir="ltr" class="min-w-0 flex-1 break-all font-mono text-sm">{record.value}</span>
              <Show when={record.state === "ok"}
                fallback={<IconWarningCircle aria-hidden="false" aria-label="Wrong" role="img" class="size-5 shrink-0 text-destructive-text" />}>
                <IconCheckCircle aria-hidden="false" aria-label="Correct" role="img" class="size-5 shrink-0 text-success" />
              </Show>
              <IconButton aria-label={`Copy ${record.type}`} variant="ghost"
                onClick={() => void navigator.clipboard.writeText(record.value).catch(() => {})}>
                <IconCopy class="size-[18px] text-muted-foreground" />
              </IconButton>
            </li>
          )}
        </For>
      </Rows>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onCheck()}>Check</Button>
      </PageActions>
    </>
  );
}
