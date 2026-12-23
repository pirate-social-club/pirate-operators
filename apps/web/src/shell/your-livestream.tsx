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

/** Over the full-screen feed: below the phone header, at the top on a computer. */
export function YourLivestreamOverFeed(props: { readonly onResume: () => void }) {
  return (
    <div class="absolute inset-x-4 top-[calc(env(safe-area-inset-top,0px)+4.5rem)] z-30 md:inset-x-6 md:top-4">
      <YourLivestream onResume={() => props.onResume()} />
    </div>
  );
}
