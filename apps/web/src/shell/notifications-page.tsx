import type { ParentProps } from "solid-js";
import { Type } from "../design-system.ts";

/**
 * Notifications route matching Paper `Screens/Shell/Notifications` (`AMU-0`).
 * Live communities do not expose a notifications read yet, so this renders the
 * screen's empty state without inventing a server read. The app passes no
 * children; stories pass the planned rows and states.
 */
export function NotificationsPage(props: ParentProps) {
  return (
    <main
      data-route-path="/notifications"
      class="mx-auto flex w-full max-w-[560px] flex-col gap-2 px-4 pt-2 pb-8 md:pt-12"
    >
      <Type
        as="h1"
        variant="h2"
        class="text-2xl leading-8 font-semibold tracking-tight text-foreground"
      >
        Notifications
      </Type>
      {props.children ?? <p class="pt-2 text-base leading-6 text-muted-foreground">Nothing yet.</p>}
    </main>
  );
}
