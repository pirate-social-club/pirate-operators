import { For, Show, createSignal } from "solid-js";
import { Button } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { PageActions } from "../management/page-actions.tsx";
import { auctionDeadline, auctionText as t } from "./auction-states-locale.ts";
import { storeText as store, storeValue } from "./name-store-locale.ts";
import { Group, Lines, Row, Rows } from "./names-parts.tsx";

/** A fresh revision authorizes one press after session and pending requests reconcile.
 * The caller owns persistence, signing, polling and revalidation at the safe block.
 * An unknown result permits only a read. Never advance on a wallet reply alone. */
export type Recovery =
  | { status: "ready"; revision: string }
  | { status: "waiting" | "checking" | "unknown"; onCheck?: () => void };

function pressGate(current: () => Recovery) {
  let consumed: string | undefined;
  const [pressed, setPressed] = createSignal<string>();
  return {
    disabled() {
      const state = current();
      return state.status !== "ready" || pressed() === state.revision;
    },
    run(action: () => void) {
      const state = current();
      if (state.status !== "ready" || consumed === state.revision) return;
      consumed = state.revision;
      setPressed(consumed);
      action();
    },
  };
}

function Recheck(props: { check: () => void }) {
  const [busy, setBusy] = createSignal(false);
  return <Button size="sm" variant="outline" disabled={busy()} onClick={event => {
    if (event.currentTarget.disabled) return;
    event.currentTarget.disabled = true;
    setBusy(true);
    props.check();
  }}>{t("retry")}</Button>;
}

function Pending(props: { recovery: Recovery }) {
  const retry = () => {
    const state = props.recovery;
    return state.status === "unknown" && state.onCheck;
  };
  return <Show when={props.recovery.status !== "ready"}>
    <div role="status" class="flex items-center justify-between gap-2">
      {props.recovery.status === "unknown" ? t("unchecked") : t(props.recovery.status === "waiting" ? "waiting" : "checking")}
      <Show when={retry()}>{check => <Recheck check={check()} />}</Show>
    </div>
  </Show>;
}

type Block =
  | { reason: "moved" | "paused" | "unpaid" | "permission" | "unheld" }
  | { reason: "royalty" | "renewal"; current: string; limit: string };

function reason(block: Block) {
  return "limit" in block ? t(block.reason, { current: block.current, limit: block.limit }) : t(block.reason);
}

type ReleaseTerms = { kind: "free" | "unlisted" } | { kind: "paid"; price: string; renewal: string };
function terms(after: ReleaseTerms) {
  return after.kind === "paid" ? t("paid", { price: after.price, renewal: after.renewal }) : t(after.kind);
}

/** Use these reviews only for a verified unregistered name with no open lot.
 * "noBids" requires a closed bidding window with zero bids. "expired" requires
 * the winner's settlement window to have elapsed. Pass only the selected method's
 * permission and hold. Prices are already formatted with their currency. */
type Review = { previous: "none" | "noBids" | "expired"; locked: boolean } & (
  | { phase: "start"; held: boolean; allowed: boolean; renewal: string; replaces?: string; days: number;
      sale: { kind: "highest"; price: string } | { kind: "drops"; price: string; floor: string } }
  | { phase: "release"; after: ReleaseTerms }
);

export type AuctionState =
  | Review
  | { phase: "held"; result: "notStarted" | "unsold" | "cancelled"; after: ReleaseTerms }
  | { phase: "running"; bids: "none" | "present" | "unknown" | "falling"; blocked?: Block }
  | { phase: "winner"; deadline: number; blocked?: Block }
  | { phase: "started" | "sold" | "released" | "unknown" };

type Step = "close" | "refundExpired" | "clear" | "release" | "lock" | "hold" | "allow" | "create";
export type AuctionAction = Step | "reviewStart" | "reviewRelease" | "cancel" | "settle" | "enable" | "royalty" | "renewal";

function remaining(review: Review): Step[] {
  const steps: Step[] = [];
  if (review.previous === "noBids") steps.push("close");
  if (review.previous === "expired") steps.push("refundExpired");
  if (review.phase === "release") {
    if (review.locked) steps.push("clear");
    steps.push("release");
  } else {
    if (!review.locked) steps.push("lock");
    if (!review.held) steps.push("hold");
    if (!review.allowed) steps.push("allow");
    steps.push("create");
  }
  return steps;
}

function summary(review: Review) {
  if (review.phase === "release") return <Rows><Row label={t("reviewRelease")} detail={terms(review.after)} /></Rows>;
  const sale = review.sale;
  return <>
    <Rows><Row label={store(sale.kind === "highest" ? "highestWins" : "drops")}
      detail={review.replaces ? t("replaces", { price: review.replaces }) : undefined} /></Rows>
    <Lines lines={[
      [store("startsAt"), storeValue(sale.price)],
      ...("floor" in sale ? [[store("lowestPrice"), storeValue(sale.floor)] as const] : []),
      [store("renewal"), store("annual", { price: review.renewal })],
      [t("duration"), String(review.days)],
    ]} />
  </>;
}

/** Supplement the existing Store screen. Only wire supported actions. reviewStart
 * and reviewRelease open fresh previews. All other callbacks request one step.
 * A proven sale takes precedence over a lingering hold, missing evidence uses unknown. */
export function AuctionControls(props: {
  state: AuctionState;
  recovery: Recovery;
  actions: Partial<Record<AuctionAction, (action: AuctionAction) => void>>;
}) {
  const gate = pressGate(() => props.recovery);
  const button = (action: AuctionAction, label: string, disabled = false, secondary = false) =>
    <Button size="lg" class="w-full md:w-auto md:px-7" variant={secondary ? "outline" : undefined}
      disabled={disabled || gate.disabled() || !props.actions[action]}
      onClick={() => { if (!disabled) gate.run(() => props.actions[action]?.(action)); }}>{label}</Button>;

  function repair(block: Block) {
    if ("limit" in block) {
      return props.actions[block.reason] && button(block.reason, t("setLimit", { limit: block.limit }));
    }
    const action = block.reason === "permission" ? "allow" : block.reason === "unpaid" ? "enable"
      : block.reason === "unheld" ? "hold" : undefined;
    return action && props.actions[action] && button(action, t(action));
  }

  function content(state: AuctionState) {
    switch (state.phase) {
      case "start":
      case "release": {
        const steps = remaining(state);
        return <>
          {summary(state)}
          <Group label={t("next")}>
            <Rows><For each={steps}>{(step, index) => <Row label={t(step)} value={String(index() + 1)} />}</For></Rows>
          </Group>
          <PageActions>{button(steps[0], t(steps[0]))}</PageActions>
        </>;
      }
      case "held":
        return <>
          <Group label={t("held")}><Rows>
            <Row label={state.result === "notStarted" ? t("notStarted") : store(state.result)} detail={terms(state.after)} />
          </Rows></Group>
          <PageActions>
            {button("reviewStart", t("reviewStart"))}
            {button("reviewRelease", t("reviewRelease"), false, true)}
          </PageActions>
        </>;
      case "winner":
      case "running": {
        const block = state.blocked;
        const date = state.phase === "winner" && auctionDeadline(state.deadline);
        const bids = state.phase === "running" && state.bids;
        return <>
          <Show when={block}>{item => <Rows>
            <Row label={t("onHold")} detail={reason(item())} />
            <Show when={bids === "falling"}><Row label={t("falling")} /></Show>
          </Rows>}</Show>
          <div role="status">
            {state.phase === "winner" ? date ? t("winner", { date }) : t("unknown")
              : bids === "present" ? t("present") : bids === "unknown" ? t("history") : null}
          </div>
          <PageActions>
            {block && repair(block)}
            {state.phase === "winner" ? button("settle", t("settle"), !!block || !date)
              : button("cancel", store("cancelAuction"), bids !== "none" && bids !== "falling", true)}
          </PageActions>
        </>;
      }
      default:
        return <div role="status"><Rows><Row label={state.phase === "sold" ? store("sold") : t(state.phase)} /></Rows></div>;
    }
  }
  return <div {...liveStatusLocaleAttrs(liveStatusLocale())} class="contents">
    <Pending recovery={props.recovery} />
    {content(props.state)}
  </div>;
}

/** One pinned member view per lot. Outbid needs a verified bid and no linked
 * wallet leading. Only a matching RefundPaid supplies refundPaid. Omit it for
 * unknown history and credits. Deadlines are absolute UTC milliseconds. */
export type MemberAuction = { id: string; name: string } & (
  | { status: "outbid"; refundPaid?: string; blocked?: Block; insufficient?: boolean }
  /** Supply verified eligibility in UTC milliseconds, independent of a winner's deadline. */
  | { status: "leading"; blocked?: Block; refundEligibleAt?: number }
  | { status: "won"; deadline: number; blocked?: Block }
  | { status: "stopped"; refundPaid?: string }
  | { status: "expired" | "checking" | "unknown" }
);

type MemberAction = "bid" | "settle" | "refundExpired";
function memberView(item: MemberAuction): { detail: string; action?: MemberAction; disabled?: boolean } {
  const paid = "refundPaid" in item && item.refundPaid ? store("returnedToWallet", { amount: item.refundPaid }) : "";
  const block = "blocked" in item && item.blocked;
  const join = (...lines: string[]) => lines.filter(Boolean).join(" · ");
  const pause = block ? join(t("onHold"), reason(block)) : "";
  switch (item.status) {
    case "outbid":
      return { detail: join(store("outbid"), paid, pause, block ? t("noBids") : item.insufficient ? store("insufficientToken", { token: "$USDm" }) : ""),
        action: "bid", disabled: !!block || item.insufficient };
    case "leading": {
      if (!block) return { detail: t("leading") };
      const date = item.refundEligibleAt === undefined ? undefined : auctionDeadline(item.refundEligibleAt);
      return { detail: join(t("leading"), pause, t("noBids"), date ? t("refundIfHeld", { date }) : "") };
    }
    case "won": {
      const date = auctionDeadline(item.deadline);
      if (!date) return { detail: t("unknown") };
      return { detail: join(store("won"), pause, t(block ? "fix" : "getBy", { date })), action: "settle", disabled: !!block };
    }
    case "expired": return { detail: store("unsold"), action: "refundExpired" };
    case "checking": return { detail: t("last") };
    case "stopped": return { detail: join(t("stopped"), paid) };
    case "unknown": return { detail: t("unknown") };
  }
}

/** Place above NamesForSale. Bid opens the existing bid sheet. Collection stays
 * on the Store, independent of this list and its event history. */
export function YourAuctions(props: {
  auctions: readonly MemberAuction[];
  recovery: Recovery;
  onAction: (id: string, action: MemberAction) => void;
}) {
  const gate = pressGate(() => props.recovery);
  return <div {...liveStatusLocaleAttrs(liveStatusLocale())} class="contents">
    <Pending recovery={props.recovery} />
    <Show when={props.auctions.length}>
      <Group label={t("yours")}>
        <Rows label={t("yours")}>
          <For each={props.auctions}>{item => {
            const view = memberView(item);
            const action = view.action;
            const label = store(action === "bid" ? "bid" : action === "settle" ? "getName" : "getRefund");
            return <Row label={item.name} detail={view.detail} right={action &&
              <Button size="sm" variant="outline" disabled={gate.disabled() || view.disabled}
                aria-label={action === "bid" ? store("bidOn", { name: item.name }) : t("action", { label, name: item.name })}
                onClick={() => { if (!view.disabled) gate.run(() => props.onAction(item.id, action)); }}>{label}</Button>
            } />;
          }}</For>
        </Rows>
      </Group>
    </Show>
  </div>;
}
