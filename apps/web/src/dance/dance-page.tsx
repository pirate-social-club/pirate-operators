// The frame every full-page Dance screen shares: the standard page header, and
// skeletons in the shape of what is loading.
import type { JSX } from "@solidjs/web";
import {
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Skeleton,
  Type,
} from "../design-system.ts";
import { ListSkeleton } from "../ui/list-skeleton.tsx";

export const DANCE_PAGE =
  "mx-auto flex min-h-dvh w-full max-w-[640px] flex-col gap-5 bg-background px-5 pb-5 text-foreground md:px-0 md:py-8 [--state-above:calc(env(safe-area-inset-top)_+_4.75rem)] [--state-below:1.25rem] md:[--state-above:5.75rem]";

export function DancePageHeader(props: {
  readonly title: string;
  readonly backLabel?: string;
  readonly onBack: () => void;
}) {
  return (
    <>
      {/* Below a selected dance, which covers the page at z-30. */}
      <MobilePageHeader
        class="sticky z-20 -mx-5 md:hidden"
        density="compact"
        title={props.title}
        backAriaLabel="Back"
        onBackClick={() => props.onBack()}
      />
      <div class="flex items-center gap-2 max-md:sr-only">
        <IconButton
          aria-label={props.backLabel ?? "Back"}
          class="-ms-2 max-md:hidden"
          variant="ghost"
          onClick={() => props.onBack()}
        >
          <IconArrowLeft class="size-5" />
        </IconButton>
        <Type as="h1" variant="h2">{props.title}</Type>
      </div>
    </>
  );
}

export function DancePage(props: {
  readonly title: string;
  readonly backLabel?: string;
  readonly onBack: () => void;
  readonly children: JSX.Element;
}) {
  return (
    <main class={DANCE_PAGE}>
      <DancePageHeader title={props.title} backLabel={props.backLabel} onBack={props.onBack} />
      {props.children}
    </main>
  );
}

/** The song's dances, two across. */
export function DanceGridSkeleton() {
  return (
    <div role="status" aria-label="Loading dances" class="grid grid-cols-2 gap-1">
      <span class="sr-only">Loading dances</span>
      {Array.from({ length: 4 }, () => (
        <Skeleton class="aspect-[177/300] w-full rounded-lg" />
      ))}
    </div>
  );
}

function RecordingSkeleton() {
  return (
    <div role="status" aria-label="Loading your recording">
      <span class="sr-only">Loading your recording</span>
      <Skeleton class="mx-auto h-[70dvh] w-full max-w-[24rem] rounded-xl" />
    </div>
  );
}

/** Header and skeleton for a Dance address whose content is not here yet. */
export function DancePageLoading(props: {
  readonly kind: "song" | "queue" | "recording";
  readonly onBack: () => void;
}) {
  const skeleton = () =>
    props.kind === "queue"
      ? <ListSkeleton tile label="Loading the queue" rows={3} class="-mt-5 md:mt-0" />
      : props.kind === "recording"
        ? <RecordingSkeleton />
        : <DanceGridSkeleton />;
  return (
    <DancePage
      title={props.kind === "queue" ? "Queue" : props.kind === "recording" ? "Dance" : "Dances"}
      backLabel={props.kind === "queue" ? undefined : "Back to song"}
      onBack={props.onBack}
    >
      {skeleton()}
    </DancePage>
  );
}

/** Which skeleton an address waits behind. */
export function danceLoadingKind(route: {
  readonly kind: string;
  readonly route?: { readonly kind: string };
}): "song" | "queue" | "recording" {
  const kind = route.route?.kind;
  if (kind === "queue") return "queue";
  return kind === "review" || kind === "result" ? "recording" : "song";
}
