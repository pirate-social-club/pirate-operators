import { Show } from "solid-js";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import { accountRestrictedSentence } from "./account-restricted.ts";

/** Top-of-app notice shown while the signed-in account is restricted. */
export function RestrictedAccountBanner(props: { blocked: boolean }) {
  return (
    <Show when={props.blocked}>
      <p
        role="status"
        data-account-restricted
        {...liveStatusLocaleAttrs(liveStatusLocale())}
        class="border-b border-border-soft bg-card px-4 py-2 text-center text-sm text-muted-foreground"
      >
        {accountRestrictedSentence()}
      </p>
    </Show>
  );
}
