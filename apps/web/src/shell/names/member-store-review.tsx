import { For, Show, createSignal, onCleanup, onSettled } from "solid-js";
import { Button } from "../../design-system.ts";
import { liveStatusLocale } from "../../live-status-locale.ts";
import { storeText as t, storeValue } from "./name-store-locale.ts";
import { nameDay, nameText, yearsText } from "./names-locale.ts";
import { Lines, NamesPage } from "./names-parts.tsx";
import { amount, terms, type Pin, type Price, type Selection } from "./member-store-reads.ts";

type Review = Awaited<ReturnType<typeof terms>>
  | { status: "changed"; shownName: string }
  | { status: "loading" | "expired" | "failed" };

function message(status: Review["status"], tld: string) {
  switch (status) {
    case "loading": return nameText("checking");
    case "failed": return nameText("unchecked");
    case "changed": return t("priceChanged");
    case "expired": return t("expiredTerms");
    case "taken": return nameText("markTaken");
    case "reserved": return nameText("markReserved");
    case "not_for_sale": return t("notForSale");
    case "disabled": return t("disabledSales", { suffix: "." + tld });
    case "for_sale": return "";
  }
}

export function MemberStoreReview(props: { target: Selection; wallet: string; back: () => void }) {
  const [years, setYears] = createSignal(1);
  const [review, setReview] = createSignal<Review>({ status: "loading" });
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heading: HTMLHeadingElement | undefined;
  // Price acknowledgement must never reset the newest evidence for this selection.
  let latest: Pin | undefined;
  let reviewed: Price | undefined;

  function expire() {
    const current = review();
    if (current.status === "for_sale" && current.deadline <= Date.now()) setReview({ status: "expired" });
  }

  async function read(duration: number, refresh = false) {
    active?.abort();
    clearTimeout(timer);
    active = new AbortController();
    const { signal } = active;
    setYears(duration);
    setReview({ status: "loading" });
    try {
      const result = await terms(props.target, props.wallet, duration, signal, latest);
      if (signal.aborted) return;
      latest = result.pin;
      if (result.status === "for_sale") {
        const previous = reviewed ?? props.target.listed;
        if (!refresh && previous && (previous.firstYearPrice !== result.firstYearPrice || previous.decimals !== result.decimals)) {
          setReview({ status: "changed", shownName: result.shownName });
          return;
        }
        reviewed = { firstYearPrice: result.firstYearPrice, decimals: result.decimals };
        timer = setTimeout(() => setReview({ status: "expired" }), result.deadline - Date.now());
      }
      setReview(result);
    } catch {
      if (!signal.aborted) setReview({ status: "failed" });
    }
  }

  onSettled(() => {
    heading?.focus();
    window.addEventListener("focus", expire);
    document.addEventListener("visibilitychange", expire);
    void read(1);
  });
  onCleanup(() => {
    active?.abort();
    clearTimeout(timer);
    window.removeEventListener("focus", expire);
    document.removeEventListener("visibilitychange", expire);
  });

  const name = () => {
    const result = review();
    return "shownName" in result ? result.shownName : props.target.shownName;
  };
  const offer = () => {
    const result = review();
    return result.status === "for_sale" ? result : undefined;
  };
  return (
    <NamesPage title={t("review")} onBack={props.back}>
      <div class="flex flex-col gap-2">
        <h2 ref={heading} tabindex={-1} class="break-all text-2xl font-semibold"><bdi dir="ltr">{name()}</bdi></h2>
        <p class="text-sm text-muted-foreground">{t("reviewOnly")}</p>
      </div>
      <label class="flex items-center justify-between gap-3">
        {nameText("howLong")}
        <select class="h-11 rounded-lg border border-input bg-background px-3" value={String(years())}
          onChange={event => void read(Number(event.currentTarget.value))}>
          <For each={[1, 2, 3, 4, 5]}>{n => <option value={String(n)}>{yearsText(n)}</option>}</For>
        </select>
      </label>
      <div role="status" class="[&_dd]:min-w-0 [&_dd]:[overflow-wrap:anywhere] [&_dt]:shrink-0">
        <Show when={offer()} keyed fallback={message(review().status, props.target.tld)}>
          {quote => {
            const money = (value: bigint) => storeValue(amount(value, quote.decimals));
            const time = new Intl.DateTimeFormat(liveStatusLocale(), {
              dateStyle: "medium", timeStyle: "medium", timeZone: "UTC", numberingSystem: "latn",
            }).format(quote.deadline);
            return (
              <>
                <Lines lines={[
                  [t("firstYear"), money(quote.firstYearPrice)],
                  [t("renewal"), t("annual", { price: amount(quote.renewal, quote.decimals) })],
                  [t("estimatedExpiry"), nameDay(quote.expiry)],
                  [t("total"), money(quote.total)],
                  [nameText("paidIn"), storeValue("$USDm")],
                  [t("wallet"), storeValue(props.wallet)],
                  [t("balance"), money(quote.balance)],
                  [t("validUntil"), time + " UTC"],
                ]} />
                <Show when={quote.balance < quote.total}>
                  <p class="mt-3 text-warning">{t("insufficientToken", { token: "$USDm" })}</p>
                </Show>
              </>
            );
          }}
        </Show>
      </div>
      <Button variant="outline" onClick={() => void read(years(), true)}>{t("refreshTerms")}</Button>
    </NamesPage>
  );
}
