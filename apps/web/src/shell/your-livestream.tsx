import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Button } from "../design-system.ts";

/** Only the host sees this. References: Paper "Feed" and "CommunityPage". */
export function YourLivestream(props: {
  /** The community page already has one main button, Post. */
  readonly secondary?: boolean;
  readonly onResume: () => void;
}) {
  return (
    <section
      aria-label="Your livestream"
      class="flex min-h-16 items-center gap-3 rounded-2xl border border-border bg-card px-4 py-2 text-card-foreground"
    >
      <span class="min-w-0 flex-1 font-semibold">Your livestream</span>
      <Button class="h-11 px-5" onClick={() => props.onResume()} variant={props.secondary ? "secondary" : "default"}>
        Resume
      </Button>
    </section>
  );
}

/** The full-screen feed with the bar: over the picture on a phone, below the
 * header, and above a shorter picture on a computer. */
export function FeedWithLivestream(props: {
  /** Set while the host's own broadcast is on. */
  readonly onResume?: () => void;
  readonly children: JSX.Element;
}) {
  return (
    <div class={props.onResume ? "relative md:[--feed-height:calc(100vh-5.5rem)]" : "relative"}>
      <Show when={props.onResume}>
        <div class="absolute inset-x-4 top-[calc(env(safe-area-inset-top,0px)+4.5rem)] z-30 md:static md:px-6 md:pb-2 md:pt-4">
          <YourLivestream onResume={() => props.onResume?.()} />
        </div>
      </Show>
      {props.children}
    </div>
  );
}
