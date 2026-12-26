import {
  createEffect,
  createSignal,
  For,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import { cn } from "../design-system.ts";

/** Playback policy for one host-rendered row in the Home vertical feed. */
export interface FeedRowContext {
  readonly active: Accessor<boolean>;
  readonly autoplay: Accessor<boolean>;
  readonly hasUserInteracted: Accessor<boolean>;
  readonly markUserInteracted: () => void;
  readonly muted: Accessor<boolean | undefined>;
  readonly reportMuteToggle: (muted: boolean) => void;
}

/**
 * Vertical snap-scrolling container for host-rendered Home feed rows. Matches
 * the kit VerticalFeed placeholder contract without pulling MediaPost,
 * MediaMore, or the kit VideoPlayer into Home's initial bundle.
 */
export function FeedScroll(props: {
  readonly posts: readonly Readonly<{ readonly id: string }>[];
  readonly renderPlaceholder: (id: string, context: FeedRowContext) => JSX.Element;
  readonly autoplay?: boolean;
  readonly hasMore?: boolean;
  readonly initialPostId?: string;
  readonly muted?: boolean;
  readonly feedLabel?: string;
  readonly class?: string;
  readonly onActivePostChange?: (postId: string, index: number) => void;
  readonly onEndReached?: (fromSwipe: boolean) => void;
  readonly onMuteToggle?: (postId: string, muted: boolean) => void;
}) {
  let containerRef: HTMLDivElement | undefined;
  const [activeIndex, setActiveIndex] = createSignal(0, { ownedWrite: true });
  // Opening at the remembered row is not a swipe.
  let fromSwipe = false;
  let scrollingByKey = false;
  function moveTo(index: number) {
    fromSwipe = true;
    setActiveIndex(index);
  }
  const [hasUserInteracted, setHasUserInteracted] = createSignal(false);
  const markUserInteracted = () => {
    if (!hasUserInteracted()) setHasUserInteracted(true);
  };

  createEffect(
    () => activeIndex(),
    (index) => {
      untrack(() => {
        const post = props.posts[index];
        if (post) props.onActivePostChange?.(post.id, index);
        if (props.hasMore && index >= props.posts.length - 2) {
          props.onEndReached?.(fromSwipe);
        }
      });
    },
  );

  onSettled(() => {
    const el = containerRef;
    if (!el || !props.initialPostId || props.posts.length === 0) return;
    const index = props.posts.findIndex((post) => post.id === props.initialPostId);
    if (index >= 0) {
      el.scrollTo({ top: index * el.clientHeight, behavior: "auto" });
      setActiveIndex(index);
    }
  });

  // An interruption may be the last event. Read the visible row even if
  // the browser sends neither another scroll nor scrollend.
  function interruptKeyScroll() {
    if (!scrollingByKey) return;
    scrollingByKey = false;
    queueMicrotask(handleScroll);
  }

  const handleScroll = () => {
    const el = containerRef;
    if (!el || el.clientHeight === 0) return;
    const newIndex = Math.round(el.scrollTop / el.clientHeight);
    // The key already selected its destination. Frames still showing the
    // previous row aren't another swipe back and forth.
    if (scrollingByKey && newIndex !== activeIndex()) return;
    scrollingByKey = false;
    if (
      newIndex !== activeIndex() &&
      newIndex >= 0 &&
      newIndex < props.posts.length
    ) {
      moveTo(newIndex);
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (["PageUp", "PageDown", "Home", "End", " "].includes(event.key))
      return interruptKeyScroll();
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown" && activeIndex() < props.posts.length - 1) {
      nextIndex = activeIndex() + 1;
    } else if (event.key === "ArrowUp" && activeIndex() > 0) {
      nextIndex = activeIndex() - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    scrollingByKey = true;
    moveTo(nextIndex);
    containerRef?.scrollTo({
      top: nextIndex * containerRef.clientHeight,
      behavior: "smooth",
    });
  };

  return (
    <Show when={props.posts.length > 0}>
      <div
        ref={(el) => {
          containerRef = el;
          el.onscrollend = interruptKeyScroll;
        }}
        role="region"
        aria-label={props.feedLabel ?? "Media feed"}
        tabindex={0}
        class={cn(
          "h-[100dvh] w-full snap-y snap-mandatory overflow-y-scroll [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:h-screen",
          props.class,
        )}
        onWheel={interruptKeyScroll}
        onTouchStart={interruptKeyScroll}
        onPointerDown={interruptKeyScroll}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
      >
        <For each={props.posts} keyed={(post) => post.id}>
          {(post, index) => {
            const id = untrack(post).id;
            return (
              <div class="h-[100dvh] w-full snap-start snap-always md:h-screen">
                {props.renderPlaceholder(id, {
                  active: () => index() === activeIndex(),
                  autoplay: () =>
                    props.autoplay !== false && index() === activeIndex(),
                  hasUserInteracted,
                  markUserInteracted,
                  muted: () => props.muted,
                  reportMuteToggle: (muted) =>
                    props.onMuteToggle?.(id, muted),
                })}
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
