import { For, Show, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { Button } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { reminderText as t, reminderTime } from "./member-expiry-locale.ts";
import { readReminders, reminderScope, type ReminderScope, type RenewalSelection } from "./member-expiry-read.ts";
import { amount, type Pin } from "./member-store-reads.ts";
import { storeText } from "./name-store-locale.ts";
import { nameText } from "./names-locale.ts";
import { Group, Rows } from "./names-parts.tsx";

type Review = (selection: RenewalSelection) => void;
type Snapshot = Awaited<ReturnType<typeof readReminders>>;

export function MemberExpiryNotices(props: ReminderScope & { onReview: Review }) {
  const scope = createMemo(() => reminderScope(props));
  return (
    <div {...liveStatusLocaleAttrs(liveStatusLocale())}>
      <Group label={t("title")}>
        <Show when={scope()} keyed fallback={<p role="status">{t("failed")}</p>}>
          {current => <Notices scope={current} onReview={props.onReview} />}
        </Show>
      </Group>
    </div>
  );
}

function Notices(props: { scope: NonNullable<ReturnType<typeof reminderScope>>; onReview: Review }) {
  const [snapshot, setSnapshot] = createSignal<Snapshot>();
  const [status, setStatus] = createSignal(nameText("checking"));
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: Pin | undefined;

  function reset(message: string) {
    clearTimeout(timer);
    active?.abort();
    setSnapshot(undefined);
    setStatus(message);
  }
  const offline = () => reset(t("failed"));
  function fresh(current: Snapshot) {
    if (current !== snapshot() || active?.signal.aborted) return false;
    if (!navigator.onLine || Date.now() >= current.deadline || Date.now() < Number(current.pin.at) * 1000) {
      reset(t("stale"));
      return false;
    }
    return true;
  }
  function recheck() {
    const current = snapshot();
    if (current) fresh(current);
  }

  async function refresh() {
    if (!navigator.onLine) return offline();
    reset(nameText("checking"));
    active = new AbortController();
    const { signal } = active;
    timer = setTimeout(() => reset(t("failed")), 15_000);
    try {
      const result = await readReminders(props.scope, signal, latest);
      if (signal.aborted) return;
      if (!navigator.onLine) return offline();
      clearTimeout(timer);
      latest = result.pin;
      setSnapshot(result);
      setStatus(result.rows.length ? "" : t("empty"));
      timer = setTimeout(() => reset(t("stale")), result.deadline - Date.now());
    } catch {
      if (!signal.aborted) reset(t("failed"));
    }
  }

  onSettled(() => {
    window.addEventListener("offline", offline);
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    void refresh();
  });
  onCleanup(() => {
    active?.abort();
    clearTimeout(timer);
    window.removeEventListener("offline", offline);
    window.removeEventListener("focus", recheck);
    document.removeEventListener("visibilitychange", recheck);
  });

  return (
    <>
      <p role="status">{status()}</p>
      <Show when={snapshot()} keyed>
        {current => (
          <Show when={current.rows.length}>
            <Rows label={t("title")}>
              <For each={current.rows}>
                {row => (
                  <li class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div class="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                      <p class="text-base font-medium text-foreground"><bdi dir="ltr">{row.shownName}</bdi></p>
                      <p class="text-warning">{t(row.bucket)} · {row.bucket === "grace"
                        ? t("ends") + " " + reminderTime(row.graceEnd)
                        : nameText("expiresOn", { date: reminderTime(row.expiry) })}</p>
                      <p>{storeText("annual", { price: amount(row.price, current.decimals) })}</p>
                      <p>{storeText("wallet")} <bdi dir="ltr">{row.selection.owner}</bdi></p>
                    </div>
                    <Button type="button" variant="ghost" class="text-primary-text"
                      aria-label={t("review") + " " + row.shownName}
                      onClick={() => { if (fresh(current)) props.onReview(row.selection); }}>
                      {t("review")}
                    </Button>
                  </li>
                )}
              </For>
            </Rows>
          </Show>
        )}
      </Show>
      <Button type="button" variant="ghost" onClick={() => void refresh()}>{t("refresh")}</Button>
    </>
  );
}
