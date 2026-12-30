import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { IconCaretRight, Type } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { blockedAccountsFailedText, blockedAccountsHeading } from "../../live/account-restricted.ts";
import { memberFetch } from "../../live/member-service.ts";
import { recheckSessionOn401 } from "../../live/session-recheck.ts";
import { fallbackUserName } from "../fallback-name.ts";
import { fragmentNavigationHref } from "../routing.ts";

interface BlockedAccount { readonly authorId: string; readonly displayName: string | null }
const profileHref = (authorId: string) =>
  fragmentNavigationHref(`/#profile-${authorId}`, typeof location === "undefined" ? undefined : new URL(location.href));

/** Plain owner-only list in Settings linking to each blocked profile, shown only when non-empty. */
export function BlockedAccounts(props: { authorityKey: string; transport?: typeof fetch }) {
  return <Show when={props.authorityKey} keyed>{(key) => <BlockedList transport={props.transport} current={() => props.authorityKey === key} />}</Show>;
}

function BlockedList(props: { current: () => boolean; transport?: typeof fetch }) {
  const controller = new AbortController(), { signal } = controller;
  onCleanup(() => controller.abort());
  const [accounts, setAccounts] = createSignal<BlockedAccount[]>([]), [failed, setFailed] = createSignal(false);
  onSettled(() => {
    void memberFetch("/api/profile/operator/blocked", {
      cache: "no-store", credentials: "same-origin", redirect: "error", signal, headers: { accept: "application/json" },
    }, props.transport)
      .then((response) => {
        if (response.status === 401) return recheckSessionOn401().then(() => Promise.reject());
        return response.ok ? (response.json() as Promise<{ accounts?: unknown }>) : Promise.reject();
      })
      .then((body) => {
        if (signal.aborted || !props.current()) return;
        if (!Array.isArray(body?.accounts)) { setFailed(true); return; }
        setAccounts(body.accounts.filter((item): item is BlockedAccount =>
          !!item && typeof item === "object" && /^0x[0-9a-f]{64}$/.test(String((item as { authorId?: unknown }).authorId ?? ""))));
      })
      .catch(() => { if (!signal.aborted && props.current()) setFailed(true); });
  });
  return (
    <Show when={failed() || accounts().length > 0}>
      <section aria-label={blockedAccountsHeading()} {...liveStatusLocaleAttrs(liveStatusLocale())} class="py-3">
        <Type as="h2" variant="caption" class="pb-1 text-muted-foreground">{blockedAccountsHeading()}</Type>
        {failed() ? <Type role="alert" variant="caption" class="text-destructive-text">{blockedAccountsFailedText()}</Type> : (
          <ul class="flex list-none flex-col divide-y divide-border-soft p-0">
            <For each={accounts()}>
              {(item) => (
                <li>
                  <a href={profileHref(item.authorId)} class="flex min-h-12 w-full items-center justify-between gap-3 py-2 text-start text-base text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <span class="truncate">{item.displayName?.trim() || fallbackUserName(item.authorId)}</span>
                    <IconCaretRight aria-hidden="true" class="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
                  </a>
                </li>
              )}
            </For>
          </ul>
        )}
      </section>
    </Show>
  );
}
