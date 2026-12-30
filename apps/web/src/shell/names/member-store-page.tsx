import { For, Show, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { isAddress, zeroAddress } from "viem";
import { Button } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { NamesForSale } from "./name-store.tsx";
import { storeText as t } from "./name-store-locale.ts";
import { nameText } from "./names-locale.ts";
import { NameField, NamesPage } from "./names-parts.tsx";
import { amount, listings, lookup, type Enrollment, type Selection } from "./member-store-reads.ts";
import { MemberStoreReview } from "./member-store-review.tsx";

interface StoreProps {
  /** Opaque local identity that changes with the community or member session. */
  memberKey: string;
  signerWallet: string;
  enrollments: readonly Enrollment[];
  onBack: () => void;
}

export function MemberStorePage(props: StoreProps) {
  const scope = createMemo(() => {
    const { memberKey, signerWallet, enrollments } = props;
    if (!memberKey || !isAddress(signerWallet) || signerWallet === zeroAddress || !enrollments.length ||
      enrollments.some(e => !Number.isSafeInteger(e.enrollmentEpoch) || e.enrollmentEpoch < 1 ||
        !/^[a-z0-9-]{1,63}$/.test(e.tld)) || new Set(enrollments.map(e => e.tld)).size !== enrollments.length) return;
    return { memberKey, signerWallet, enrollments };
  });
  return (
    <div {...liveStatusLocaleAttrs(liveStatusLocale())}>
      <Show when={scope()} keyed fallback={<NamesPage title={t("names")} onBack={props.onBack}>
        <p role="status">{t("unavailable")}</p>
      </NamesPage>}>
        {session => <Store {...session} onBack={props.onBack} />}
      </Show>
    </div>
  );
}

function Store(props: StoreProps) {
  const [selection, setSelection] = createSignal<Selection>();
  return (
    <Show when={selection()} keyed fallback={
      <NamesPage title={t("names")} onBack={props.onBack}>
        <Browse enrollments={props.enrollments} open={setSelection} />
      </NamesPage>
    }>
      {target => <MemberStoreReview target={target} wallet={props.signerWallet} back={() => setSelection(undefined)} />}
    </Show>
  );
}

type Listing = Selection & { listed: NonNullable<Selection["listed"]> };
interface Scan {
  target: Enrollment;
  cursor: string | null;
  rows: Listing[];
  status?: "disabled" | "failed" | "partial";
  restarted?: boolean;
  hash?: unknown;
}

function Browse(props: { enrollments: readonly Enrollment[]; open: (item: Selection) => void }) {
  const [query, setQuery] = createSignal("");
  const [suffix, setSuffix] = createSignal(untrack(() => props.enrollments[0]!.tld));
  const [invalid, setInvalid] = createSignal(false);
  const [busy, setBusy] = createSignal(true);
  const [more, setMore] = createSignal(false);
  const [results, setResults] = createSignal<Scan[]>([]);
  let pending: Scan[] = [];
  let active: AbortController | undefined;
  onCleanup(() => active?.abort());

  // Round robin across suffixes. A page counts scanned candidates, even if all
  // were excluded. Bound each interaction without losing continuation tokens.
  async function scan(refresh: boolean) {
    if (refresh) {
      active?.abort();
      active = new AbortController();
      pending = props.enrollments.map(target => ({ target, cursor: null, rows: [] }));
      setResults([...pending]);
    }
    const signal = active!.signal;
    setBusy(true);
    for (let count = 0; pending.length && count < 4; count++) {
      const entry = pending.shift()!;
      try {
        const page = await listings(entry.target, entry.cursor, signal);
        if (signal.aborted) return;
        if (!page) {
          if (entry.restarted) throw new Error("Cursor expired again");
          Object.assign(entry, { rows: [], cursor: null, hash: undefined, status: undefined, restarted: true });
          pending.push(entry);
        } else if (page.status === "disabled" || page.status === "invalidated") {
          entry.rows = [];
          entry.status = page.status === "disabled" ? "disabled" : "partial";
        } else {
          if (page.status === "incomplete" || (entry.hash && entry.hash !== page.hash)) entry.status = "partial";
          entry.hash = page.hash;
          entry.rows.push(...page.rows);
          entry.cursor = page.nextCursor;
          if (entry.cursor) pending.push(entry);
        }
      } catch {
        if (signal.aborted) return;
        entry.rows = [];
        entry.status = "failed";
      }
      setResults(current => [...current]);
    }
    setMore(pending.length > 0);
    setBusy(false);
  }
  onSettled(() => { void scan(true); });

  const rows = createMemo(() => results().flatMap(entry => entry.rows));
  const messages = () => results().flatMap(({ target, status }) => {
    const suffix = "." + target.tld;
    if (status === "failed") return [t("listingsFailed", { suffix })];
    if (status === "disabled") return [t("disabledSales", { suffix })];
    return [];
  });
  return (
    <>
      <NamesForSale
        names={rows().map(({ shownName, listed }) => ({ name: shownName, price: amount(listed.firstYearPrice, listed.decimals) }))}
        onOpen={name => {
          const row = rows().find(item => item.shownName === name);
          if (row) props.open(row);
        }}
        searchForm={
          <form class="flex flex-col gap-3" role="search" onSubmit={event => {
            event.preventDefault();
            const target = lookup(query(), props.enrollments, suffix());
            setInvalid(!target);
            if (target) props.open(target);
          }}>
            <NameField label={t("searchNames")} placeholder={t("searchNames")} value={query()} invalid={invalid()}
              onInput={value => { setQuery(value); setInvalid(false); }} />
            <Show when={invalid()}><p role="alert">{nameText("invalid")}</p></Show>
            <div class="flex items-center gap-3">
              <select dir="ltr" class="h-11 min-w-0 flex-1 rounded-lg border border-input bg-background px-3"
                aria-label={t("suffix")} value={suffix()} onChange={event => setSuffix(event.currentTarget.value)}>
                <For each={props.enrollments}>{row => <option value={row.tld}>.{row.tld}</option>}</For>
              </select>
              <Button type="submit" disabled={!query().trim()}>{t("review")}</Button>
            </div>
          </form>
        } />
      <div role="status" class="flex flex-col gap-2 text-sm text-muted-foreground">
        <For each={messages()}>{message => <p>{message}</p>}</For>
        <Show when={results().some(row => row.status === "partial")}><p>{t("partialListings")}</p></Show>
        <Show when={busy()}><p>{t("loadingListings")}</p></Show>
        <Show when={!busy() && !more() && !rows().length && results().every(row => !row.status)}>
          <p>{t("noListings")}</p>
        </Show>
      </div>
      <Show when={more() && !busy()}><Button onClick={() => void scan(false)}>{t("more")}</Button></Show>
      <Button variant="outline" onClick={() => void scan(true)}>{t("refreshListings")}</Button>
    </>
  );
}
