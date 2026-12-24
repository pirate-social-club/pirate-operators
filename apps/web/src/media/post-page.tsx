// New post on a computer (Paper PostPage): the heading, the kinds this member
// can post, the form and its two buttons. Every kind of post uses this page.
// A phone gives each kind a screen of its own instead.

import type { JSX } from "@solidjs/web";
import { children, createContext, For, Show, useContext } from "solid-js";

import { IconBroadcast, IconMusicNote, IconVideoCamera, Type, cn } from "../design-system.ts";

export type PostKind = "text" | "song" | "video" | "live";

export interface PostKinds {
  readonly available: () => readonly PostKind[];
  readonly choose: (kind: PostKind) => void;
  /** A live host keeps the row over a sent song, or Live would be out of reach. */
  readonly overStatus: () => boolean;
}
export const PostKindsContext = createContext<PostKinds | null>(null);

function IconText(props: { class?: string }) {
  return (
    <svg aria-hidden="true" class={props.class} fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="16" viewBox="0 0 256 256">
      <path d="M56 88V56h144v32M128 56v144M96 200h64" />
    </svg>
  );
}

const KINDS = {
  text: { label: "Text", name: "Post text", icon: IconText },
  song: { label: "Song", name: "Post a song", icon: IconMusicNote },
  video: { label: "Video", name: "Post a video", icon: IconVideoCamera },
  live: { label: "Live", name: undefined, icon: IconBroadcast },
} as const;

/** "New post" and the kinds; no row when there is only this one. */
export function PostPageHead(props: { kind?: PostKind; only?: boolean }) {
  const kinds = useContext(PostKindsContext);
  const available = () => kinds?.available() ?? [];
  return (
    <div class="flex flex-col gap-5">
      <Type as="h1" class="text-3xl leading-9 tracking-[-0.025em]" variant="h1">
        New post
      </Type>
      <Show when={!props.only && available().some((kind) => kind !== props.kind)}>
        <div aria-label="Kind of post" class="flex w-fit max-w-full gap-1 rounded-2xl bg-card p-1" role="group">
          <For each={available()}>
            {(kind) => {
              const { label, name, icon: Icon } = KINDS[kind];
              return (
                <button
                  aria-label={name}
                  aria-pressed={kind === props.kind ? "true" : "false"}
                  class={cn(
                    "flex h-10 w-28 min-w-0 cursor-pointer items-center justify-center gap-2 rounded-xl text-base outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    kind === props.kind
                      ? "bg-secondary font-semibold text-foreground"
                      : "font-medium text-muted-foreground hover:text-foreground",
                  )}
                  data-post-kind={kind}
                  onClick={() => {
                    if (kind !== props.kind) kinds?.choose(kind);
                  }}
                  type="button"
                >
                  <Icon class="size-5 shrink-0" />
                  {label}
                </button>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function PostPage(props: {
  kind?: PostKind;
  /** Another kind would lose what is chosen here, so none is offered. */
  only?: boolean;
  children: JSX.Element;
  footer?: JSX.Element;
}) {
  const footer = children(() => props.footer);
  return (
    <div class="mx-auto flex w-full max-w-[760px] flex-col gap-8" data-post-page>
      <PostPageHead kind={props.kind} only={props.only} />
      {props.children}
      <Show when={footer()}>
        <div class="flex flex-col items-end gap-3 border-t border-border-soft pt-5">{footer()}</div>
      </Show>
    </div>
  );
}

/** A video on a computer: its upright frame, and the song beside it. */
export function VideoPostPage(props: {
  frame: JSX.Element;
  only?: boolean;
  children: JSX.Element;
  footer: JSX.Element;
}) {
  return (
    <PostPage kind="video" only={props.only} footer={<div class="flex gap-3">{props.footer}</div>}>
      <div class="flex gap-6 max-md:flex-col lg:gap-8">
        <div
          class="relative grid aspect-[9/16] w-40 shrink-0 place-items-center self-start overflow-hidden rounded-[var(--radius-2xl)] border border-border-soft bg-card lg:w-60"
          data-video-review-frame
        >
          {props.frame}
        </div>
        <div class="grid min-w-0 flex-1 content-start gap-4">{props.children}</div>
      </div>
    </PostPage>
  );
}
