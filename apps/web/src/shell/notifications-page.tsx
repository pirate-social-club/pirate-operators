import type { ParentProps } from "solid-js";
import { Type } from "../design-system.ts";
import { ErrorState } from "../ui/error-state.tsx";

/**
 * Notifications route matching Paper `Screens/Shell/Notifications` (`AMU-0`).
 * The app passes the member's list as children; without them this is the
 * screen's empty state.
 */
export function NotificationsPage(props: ParentProps) {
  return (
    <main
      data-route-path="/notifications"
      class="mx-auto flex w-full max-w-[560px] flex-col gap-2 px-4 pt-2 pb-8 md:pt-12 [--state-above:calc(var(--shell-above,0rem)_+_3rem)] [--state-below:calc(var(--shell-below,0rem)_+_2rem)] md:[--state-above:5.5rem]"
    >
      <Type
        as="h1"
        variant="h2"
        class="text-2xl leading-8 font-semibold tracking-tight text-foreground"
      >
        Notifications
      </Type>
      {props.children ?? <ErrorState page="whole" tone="calm" title="Nothing yet" />}
    </main>
  );
}
