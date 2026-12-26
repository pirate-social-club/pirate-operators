import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Show,
  onSettled,
  onCleanup,
} from "solid-js";
import { Button, Card, CardContent, CardHeader, Type } from "../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs } from "../live-status-locale.ts";
import {
  drawingsData,
  moreReadyRewards,
  olderRewardSongs,
  rewardsData,
  type RewardOperatorView,
  type RewardsData,
  type rewardWinners,
} from "./rewards-data.ts";
import { dollars, dollarInput, signRewardPayment } from "./reward-wallet.ts";
import {
  RewardPaymentPanel,
  type RewardSelection,
} from "./reward-payment-panel.tsx";
import { RewardOfferPanel } from "./reward-offer-panel.tsx";
import { RewardWinnersCard } from "./reward-winners.tsx";
import { RewardGroupPanel } from "./reward-group-panel.tsx";
import { checkUntilAnswered, type Checking } from "../../../../packages/page/check-until-answered.ts";
import { isOldPaymentId } from "../../../../packages/rewards/pay-once.ts";
import type { RewardPayment } from "../../../../packages/rewards/contracts.ts";

const field =
  "w-full rounded border border-border-soft bg-transparent p-2 text-foreground";
export function LiveRewardOperator(props: {
  csrf: string;
  onExit: () => void;
  data?: RewardsData;
  sign?: typeof signRewardPayment;
  winners?: typeof rewardWinners;
}) {
  const data = props.data ?? rewardsData(props.csrf),
    drawings = drawingsData(props.csrf);
  const locale = liveStatusLocale(), ar = locale === "ar";
  const [audit, setAudit] = createSignal("");
  const [view, setView] = createSignal<RewardOperatorView | null>(null),
    [busy, setBusy] = createSignal(false),
    [notice, setNotice] = createSignal("Loading reward operations…"),
    [selected, setSelected] = createSignal<RewardSelection | null>(null);
  const [fundHash, setFundHash] = createSignal(""),
    [fundLog, setFundLog] = createSignal("0"),
    [fundKind, setFundKind] = createSignal("prefunding"),
    [sourceHash, setSourceHash] = createSignal(""),
    [sourceAmount, setSourceAmount] = createSignal("0"),
    [fee, setFee] = createSignal("0");
  // Counts the readings of the page: the winners are read again with each.
  const [round, setRound] = createSignal(0);
  let readyClaims: HTMLElement | undefined, recordedPayments: HTMLElement | undefined;
  let stopped = false,
    refreshing = false,
    refreshSerial = 0;
  const timer = setInterval(() => {
    const current = view();
    if (
      busy() || refreshing || !current ||
      // The last claim can already count as accepted before it appears in ready.
      (current.liabilities.total === "0" && !current.offers.some((offer) => offer.state === "open"))
    )
      return;
    refreshing = true;
    void refresh()
      .catch(() => {
        if (!stopped)
          setView((current) =>
            current ? { ...current, closeReadiness: undefined } : null,
          );
      })
      .finally(() => {
        refreshing = false;
      });
  }, 15000);
  onCleanup(() => {
    stopped = true;
    clearInterval(timer);
  });
  // Every song read so far, newest first. A new one pushes the last out of the
  // overview, and it must not leave the choice with that.
  let songs: RewardOperatorView["songs"] = [],
    behind: string | null | undefined,
    readingSongs = false;
  const joined = (...lists: RewardOperatorView["songs"][]) => [
    ...new Map(lists.flat().reverse().map((song) => [song.songKey, song])).values(),
  ].reverse();
  /** The older ones follow once the page is there, one read after the other. */
  async function readOlderSongs() {
    if (readingSongs) return;
    readingSongs = true;
    try {
      while (behind && !stopped) {
        const page = await olderRewardSongs(behind);
        behind = page.next;
        songs = joined(songs, page.songs);
        if (!stopped) setView((current) => (current ? { ...current, songs } : null));
      }
    } catch {
      // The next refresh goes on from here.
    } finally {
      readingSongs = false;
    }
  }
  // How many pages of ready claims are shown. A refresh reads them all again,
  // because a paid claim leaves its page.
  let readyPages = 1;
  async function readOverview() {
    const next = await data.operator();
    let { ready, readyNext = null } = next;
    try {
      for (let page = 1; page < readyPages && readyNext; page++) {
        const more = await moreReadyRewards(readyNext);
        ready = [...ready, ...more.ready];
        readyNext = more.next;
      }
    } catch {
      // The page stays usable, and "Show more" goes on from here.
    }
    return { ...next, ready, readyNext };
  }
  async function refresh() {
    const serial = ++refreshSerial;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const next = await Promise.race([
        readOverview(),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(
            () => reject(Error("Reward confirmation refresh timed out.")),
            15000,
          );
        }),
      ]);
      if (!stopped && serial === refreshSerial) {
        songs = joined(next.songs, songs);
        if (behind === undefined) behind = next.songsEnd;
        const review = selected()?.payment;
        if (review && !next.payments.some((payment) =>
          payment.paymentId === review.paymentId && payment.guardNonce === review.guardNonce &&
          payment.state === review.state && payment.latestAttemptId === review.latestAttemptId
        )) setSelected(null);
        setView({ ...next, songs });
        setOutdated(false);
        setRound((before) => before + 1);
        void readOlderSongs();
      }
    } finally {
      clearTimeout(deadline);
    }
  }
  // After a dispatch, only an overview started afterwards can restore actions.
  // If the outcome or the overview is lost, keep reading without signing.
  const [outdated, setOutdated] = createSignal(false);
  createEffect(outdated, (active) => {
    if (!active) return;
    const reading = checkUntilAnswered({
      async ask() {
        if (busy()) return false;
        await refresh();
        return !outdated();
      },
      patienceMs: 15 * 60_000,
      onQuiet() {},
    });
    return () => reading.stop();
  });
  async function run(action: () => Promise<void>) {
    if (busy()) return;
    const initialLoad = !view();
    setBusy(true);
    setAudit("");
    if (!initialLoad) setNotice("");
    try {
      await action();
      await refresh();
      if (initialLoad) setNotice("");
    } catch (error) {
      setNotice(
        error instanceof Error
          ? (error as Error & { code?: string }).code ===
            "reward_cutoff_not_confirmed"
            ? "Still working. Entries have not closed."
            : (error as Error & { code?: string }).code ===
                "reward_cutoff_not_reached"
              ? "Entries are still open until the cutoff."
              : error.message
          : "That didn’t work. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  onSettled(() => {
    void Promise.resolve().then(() => run(async () => {}));
  });
  // A payment once opened in a wallet may be out. The service looks for it on
  // the chain and records what it finds; it never sends. The service has at most
  // one open payment, and cannot look for one from before the wallet changed.
  const [unconfirmed, setUnconfirmed] = createSignal(false);
  let looking: Checking | undefined;
  const unclear = createMemo(
    () =>
      view()?.payments.find(
        (payment) =>
          payment.everDispatched &&
          !isOldPaymentId(payment.guardNonce) &&
          !["confirmed", "cancelled"].includes(payment.state),
      )?.paymentId,
  );
  createEffect(unclear, (id) => {
    if (!id) return;
    const checking = checkUntilAnswered({
      async ask() {
        // The wallet may be asking about it now.
        if (busy()) return false;
        const { state } = await data.operation<RewardPayment>(
          `/payments/${id}/reconcile`,
          {},
        );
        if (state !== "confirmed" && state !== "cancelled") return false;
        await refresh();
        return true;
      },
      // A payment normally clears in 2 to 10 minutes.
      patienceMs: 15 * 60_000,
      onQuiet: setUnconfirmed,
    });
    looking = checking;
    return () => {
      checking.stop();
      setUnconfirmed(false);
    };
  });
  const ready = createMemo(() => {
    const rows = new Map<
      string,
      { accountId: string; wallet: string; amount: bigint; credits: number }
    >();
    for (const c of view()?.ready ?? []) {
      const row = rows.get(c.account_id) ?? {
        accountId: c.account_id,
        wallet: c.wallet,
        amount: 0n,
        credits: 0,
      };
      row.amount += BigInt(c.amount_atomic);
      row.credits++;
      rows.set(c.account_id, row);
    }
    return [...rows.values()];
  });
  const leadTo = (element: HTMLElement | undefined) => {
    element?.focus({ preventScroll: true });
    element?.scrollIntoView?.({ block: "center" });
  };
  return (
    <main
      class="mx-auto flex w-full max-w-[900px] flex-col gap-4 p-6"
      data-reward-operator
    >
      <header class="flex items-center justify-between">
        <Type as="h1" variant="h2">
          Reward payments
        </Type>
        <Button variant="ghost" onClick={props.onExit}>
          Back
        </Button>
      </header>
      <Show when={notice()}>
        <Type as="p" role="status" {...wordsAttrs(notice())}>
          {notice()}
        </Type>
      </Show>
      <Show when={view()}>
        {(current) => (
          <>
            <Type as="p">
              Testnet operations. No real-money payout is enabled.
            </Type>
            <Show when={current().simulatedWinnings}>
              <Type as="p">Drawing outcomes are simulated.</Type>
            </Show>
            <Card>
              <CardHeader>
                <Type as="h2" variant="h3">
                  Payout inventory
                </Type>
              </CardHeader>
              <CardContent>
                <Type as="p">
                  Received:{" "}
                  {dollars(
                    current().inventory.received_atomic,
                    current().decimals,
                  )}{" "}
                  · Prepared payments:{" "}
                  {dollars(
                    current().inventory.reserved_atomic,
                    current().decimals,
                  )}{" "}
                  · Paid:{" "}
                  {dollars(current().inventory.paid_atomic, current().decimals)}
                </Type>
                <Type as="p">
                  Unpaid learner winnings:{" "}
                  {dollars(current().liabilities.total, current().decimals)}.
                  Unclaimed:{" "}
                  {dollars(current().liabilities.unclaimed, current().decimals)}{" "}
                  · Held:{" "}
                  {dollars(current().liabilities.held, current().decimals)} ·
                  Verified, awaiting payment:{" "}
                  {dollars(current().liabilities.accepted, current().decimals)}.
                </Type>
                <Type as="p" variant="caption">
                  Unpaid winnings remain owed even when they are not yet funded
                  in this payout account.
                </Type>
                <Type as="p" class="break-all">
                  Dedicated payout account: {current().payoutWallet}
                </Type>
                <Type as="p">
                  Observed balance:{" "}
                  {current().observedBalanceAtomic === null
                    ? "Unavailable"
                    : dollars(
                        current().observedBalanceAtomic!,
                        current().decimals,
                      )}{" "}
                  · Recorded operator costs:{" "}
                  {dollars(current().inventory.cost_atomic, current().decimals)}
                </Type>
                <Button
                  variant="outline"
                  disabled={busy()}
                  onClick={() =>
                    void run(async () => {
                      const { complete, range } = await data.operation<{
                        complete: boolean; range: { through: string } | null;
                      }>("/audit", {});
                      if (!range) setAudit(ar ? "لا توجد إيداعات مسجلة." : "No deposits recorded.");
                      else if (complete) setAudit(ar
                        ? `اكتمل التدقيق حتى الكتلة ${range.through}.`
                        : `Caught up through block ${range.through}.`);
                      else setAudit(ar
                        ? `تم الفحص حتى الكتلة ${range.through}. كرّر التدقيق.`
                        : `Checked through block ${range.through}. Run the audit again.`);
                    })
                  }
                >
                  <span {...liveStatusLocaleAttrs(locale)}>{ar ? "تدقيق التحويلات الصادرة" : "Audit outgoing transfers"}</span>
                </Button>
                <Show when={audit()}>
                  <Type as="p" role="status" {...liveStatusLocaleAttrs(locale)}>{audit()}</Type>
                </Show>
              </CardContent>
            </Card>
            <RewardWinnersCard
              round={round()}
              read={props.winners}
              onPay={
                ready().length ? () => leadTo(readyClaims) : undefined
              }
              onFinish={() => leadTo(recordedPayments)}
            />
            <Card>
              <CardHeader>
                <h2 ref={(element) => (readyClaims = element)} tabindex={-1} class="outline-none">
                  <Type as="span" variant="h3">
                    Ready claims
                  </Type>
                </h2>
              </CardHeader>
              <CardContent class="flex flex-col gap-3">
                <Show
                  when={ready().length}
                  fallback={
                    <Type as="p">No verified claims awaiting preparation.</Type>
                  }
                >
                  <For each={ready()}>
                    {(row) => (
                      <div class="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <Type as="p" class="break-all">
                            {row.wallet}
                          </Type>
                          <Type as="p">
                            {dollars(row.amount.toString(), current().decimals)}{" "}
                            across {row.credits} credits
                          </Type>
                        </div>
                        <Button
                          disabled={busy() || outdated() || current().unmatched.length > 0}
                          onClick={() =>
                            void run(async () => {
                              setSelected({
                                action: "pay",
                                payment: await data.operation<RewardPayment>(
                                  "/payments",
                                  {
                                    id: crypto.randomUUID(),
                                    accountId: row.accountId,
                                  },
                                ),
                              });
                            })
                          }
                        >
                          Prepare payment
                        </Button>
                      </div>
                    )}
                  </For>
                </Show>
                <Show when={current().readyNext}>
                  <Button
                    variant="outline"
                    disabled={busy()}
                    onClick={() =>
                      void run(async () => {
                        readyPages++;
                      })
                    }
                  >
                    Show more
                  </Button>
                </Show>
              </CardContent>
            </Card>
            <Show when={current().unmatched.length > 0}>
              <Card>
                <CardHeader>
                  <Type as="h2" variant="h3">
                    Unmatched outgoing transfers
                  </Type>
                </CardHeader>
                <CardContent class="flex flex-col gap-4">
                  <Type as="p">
                    Reconcile payments or identify operator costs before
                    preparing another payment.
                  </Type>
                  <For each={current().unmatched}>
                    {(event) => (
                      <div class="flex flex-col gap-2">
                        <Type as="p">
                          {dollars(event.amountAtomic, current().decimals)}
                        </Type>
                        <Type as="p" class="break-all">
                          To: {event.recipient}
                        </Type>
                        <Type as="p" class="break-all">
                          Transaction: {event.transactionHash} · Log:{" "}
                          {event.logIndex}
                        </Type>
                        <Button
                          variant="outline"
                          disabled={busy()}
                          onClick={() =>
                            void run(async () => {
                              await data.operation("/costs", {
                                id: crypto.randomUUID(),
                                hash: event.transactionHash,
                                logIndex: event.logIndex,
                              });
                            })
                          }
                        >
                          Record operator cost
                        </Button>
                      </div>
                    )}
                  </For>
                </CardContent>
              </Card>
            </Show>
            <RewardPaymentPanel
              heading={(element) => (recordedPayments = element)}
              selected={selected()}
              onSelect={setSelected}
              payments={current().payments}
              busy={busy()}
              unconfirmed={unconfirmed()}
              onCheckAgain={() => looking?.again()}
              outdated={outdated()}
              onDispatchEnd={() => {
                refreshSerial++;
                setOutdated(true);
              }}
              data={data}
              run={run}
              sign={props.sign}
            />
            <Show
              when={current().managedDrawings === true}
              fallback={
                <RewardOfferPanel
                  view={current()}
                  data={data}
                  busy={busy()}
                  run={run}
                />
              }
            >
              <RewardGroupPanel
                songs={current().songs}
                offers={current().offers}
                drawings={drawings}
                onChange={() => void refresh().catch(() => {})}
              />
            </Show>
            <Card>
              <CardHeader>
                <Type as="h2" variant="h3">
                  Record reserve funding
                </Type>
              </CardHeader>
              <CardContent>
                <form
                  class="flex flex-col gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      await data.operation("/funding", {
                        id: crypto.randomUUID(),
                        kind: fundKind(),
                        hash: fundHash(),
                        logIndex: Number(fundLog()),
                        sourceUsdcAtomic:
                          fundKind() === "prefunding"
                            ? "0"
                            : dollarInput(sourceAmount(), 6),
                        sourceTransactionHash:
                          fundKind() === "prefunding"
                            ? null
                            : sourceHash() || null,
                        feeUsdcAtomic:
                          fundKind() === "prefunding"
                            ? "0"
                            : dollarInput(fee(), 6),
                      });
                    });
                  }}
                >
                  <label class="flex flex-col gap-2">
                    Source
                    <select
                      class={field}
                      value={fundKind()}
                      onChange={(e) => setFundKind(e.currentTarget.value)}
                    >
                      <option value="prefunding">Prefunded reserve</option>
                      <Show when={current().mode !== "quicknet-6343"}>
                        <option value="conversion">Manual conversion</option>
                      </Show>
                    </select>
                  </label>
                  <label class="flex flex-col gap-2">
                    Incoming prize token transaction
                    <input
                      required
                      class={field}
                      value={fundHash()}
                      onInput={(e) => setFundHash(e.currentTarget.value)}
                    />
                  </label>
                  <label class="flex flex-col gap-2">
                    Transfer log index
                    <input
                      required
                      class={field}
                      value={fundLog()}
                      onInput={(e) => setFundLog(e.currentTarget.value)}
                    />
                  </label>
                  <Show when={fundKind() === "conversion"}>
                    <label class="flex flex-col gap-2">
                      Base source transaction
                      <input
                        required
                        class={field}
                        value={sourceHash()}
                        onInput={(e) => setSourceHash(e.currentTarget.value)}
                      />
                    </label>
                    <label class="flex flex-col gap-2">
                      USDC input, dollars
                      <input
                        class={field}
                        value={sourceAmount()}
                        onInput={(e) => setSourceAmount(e.currentTarget.value)}
                      />
                    </label>
                    <label class="flex flex-col gap-2">
                      USDC conversion fee, dollars
                      <input
                        class={field}
                        value={fee()}
                        onInput={(e) => setFee(e.currentTarget.value)}
                      />
                    </label>
                  </Show>
                  <Button disabled={busy()} type="submit">
                    Verify incoming funds
                  </Button>
                </form>
              </CardContent>
            </Card>
          </>
        )}
      </Show>
      <Button
        variant="ghost"
        disabled={busy()}
        onClick={() => void run(async () => {})}
      >
        Refresh records
      </Button>
    </main>
  );
}
