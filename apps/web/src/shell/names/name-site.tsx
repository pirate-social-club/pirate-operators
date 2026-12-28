// Planned. nightowl.harbor as its own site, after Paper Names/Site (a2RA8): the
// member's profile without the app around it. It only shows; a post opens in the
// community.
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { IconCaretRight, IconShareNetwork, Type, buttonVariants, cn } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";

/** The app's profile without what needs the app: no Back, votes or comments.
 * ProfileLayout takes the community as text, so its header is repeated here. */
export function NameSite(props: {
  name: string;
  communityName: string;
  communityHref: string;
  bio?: string;
  coverSrc?: string;
  avatarSrc?: string;
  /** How the community is reached. */
  way?: "link" | "button";
  children?: JSX.Element;
}) {
  const initial = () => [...new Intl.Segmenter("en").segment(props.name)][0]?.segment.toUpperCase();
  const share = () => {
    const url = location.href;
    void (navigator.share?.({ title: props.name, url }) ?? navigator.clipboard.writeText(url)).catch(() => {});
  };
  return (
    <main class="mx-auto min-h-dvh w-full max-w-[65.5rem] bg-background pb-12 text-foreground">
      <div class="relative h-36 w-full overflow-hidden bg-muted md:h-[200px]">
        <Show when={props.coverSrc}>{(src) => <img src={src()} alt="" class="size-full object-cover" />}</Show>
        <button type="button" aria-label="Share" onClick={share}
          class="absolute end-3 top-3 grid size-10 place-items-center rounded-full bg-background/75 text-foreground backdrop-blur-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <IconShareNetwork class="size-5" />
        </button>
      </div>
      <div class="mx-auto flex w-full max-w-[640px] flex-col">
        <section aria-label="Profile" class="flex flex-wrap items-center gap-3 border-b border-border-soft px-5 pb-4 pt-5">
          <div class="grid size-20 shrink-0 place-items-center overflow-hidden rounded-full bg-secondary">
            <Show when={props.avatarSrc} fallback={<span aria-hidden="true" class="text-2xl font-semibold leading-6">{initial()}</span>}>
              {(src) => <img src={src()} alt="" class="size-full object-cover" />}
            </Show>
          </div>
          <div class="flex min-w-0 flex-1 basis-0 flex-col items-start gap-1">
            <Type as="h1" variant="h2" class="break-words leading-8">{props.name}</Type>
            <Show when={props.way !== "button"} fallback={<Type variant="caption" class="text-sm">{props.communityName}</Type>}>
              <a href={props.communityHref}
                class="flex max-w-full items-center gap-1 rounded text-sm font-medium text-primary-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span class="truncate">{props.communityName}</span>
                <IconCaretRight class="size-4 shrink-0 rtl:rotate-180" />
              </a>
            </Show>
          </div>
          <Show when={props.bio}><p class="basis-full whitespace-pre-wrap break-words md:order-1">{props.bio}</p></Show>
          <Show when={props.way === "button"}>
            <a href={props.communityHref} class={cn(buttonVariants({ variant: "outline" }), "mt-1 inline-flex w-full items-center justify-center bg-transparent md:mt-0 md:w-auto")}>
              Visit community
            </a>
          </Show>
        </section>
        <div class="px-5">{props.children}</div>
      </div>
    </main>
  );
}

/** A name nobody claimed in the app, or whose profile is hidden. */
export function NameSiteEmpty(props: { name: string; communityName: string; communityHref: string }) {
  return (
    <main class="mx-auto flex min-h-dvh w-full max-w-[640px] flex-col bg-background px-5 text-foreground">
      <div class="flex flex-1 items-center justify-center">
        <ErrorState page tone="calm" headingLevel="h1" title={props.name} description="There’s no profile here." />
      </div>
      <div class="border-t border-border-soft pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
        <a href={props.communityHref} class={cn(buttonVariants({ size: "lg" }), "inline-flex w-full items-center justify-center")}>
          Open {props.communityName}
        </a>
      </div>
    </main>
  );
}
