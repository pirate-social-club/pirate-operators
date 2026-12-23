// SongPostContent presentation @ dca054847b3d48237780dcf834b7924c5fede0af.
// Playback/access remain in SongPlayer. Unknown artwork/artist stays absent.
import { createSignal, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { IconMusicNote, Type } from "../../design-system.ts";
export function SongContentFrame(props: {
  title: string;
  artworkSrc?: string;
  /** For a page on another origin: reads the artwork without cookies. */
  artworkCrossOrigin?: "anonymous";
  artist?: string;
  titleHref?: string;
  nativeNavigation?: boolean;
  detail?: boolean;
  children: JSX.Element;
}) {
  const [failedArtworkSrc, setFailedArtworkSrc] = createSignal<string>();
  const visibleArtworkSrc = () =>
    props.artworkSrc && failedArtworkSrc() !== props.artworkSrc
      ? props.artworkSrc
      : undefined;
  return (
    <div class="flex flex-col gap-2 text-start">
      <div>
        <div class="grid items-start gap-x-3 gap-y-2 py-1 grid-cols-[auto_minmax(0,1fr)]">
          <div class="relative row-start-1 grid size-20 shrink-0 place-items-center overflow-hidden rounded-lg bg-muted sm:row-span-2 sm:size-24 sm:self-center">
            <Show
              when={visibleArtworkSrc()}
              fallback={<IconMusicNote class="size-7 text-muted-foreground" />}
            >
              {(source) => (
                <img
                  alt=""
                  aria-hidden="true"
                  class="size-full object-cover"
                  crossorigin={props.artworkCrossOrigin}
                  loading="lazy"
                  src={source()}
                  onError={() => setFailedArtworkSrc(source())}
                />
              )}
            </Show>
          </div>
          <div class="col-start-2 row-start-1 min-w-0 self-center sm:self-end">
            <div class="min-w-0">
              <div class="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0 leading-tight">
                <Show
                  when={props.detail}
                  fallback={
                    <Type
                      as="span"
                      class="line-clamp-2 max-w-full break-words font-semibold text-foreground sm:text-lg"
                      variant="body-strong"
                    >
                      <Show when={props.titleHref} fallback={props.title}>
                        {(href) => (
                          <a
                            href={href()}
                            rel={props.nativeNavigation ? "external" : undefined}
                            class="hover:underline after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                          >
                            {props.title}
                          </a>
                        )}
                      </Show>
                    </Type>
                  }
                >
                  <Type
                    as="h1"
                    class="max-w-full break-words leading-snug text-foreground"
                    variant="h2"
                  >
                    <Show when={props.titleHref} fallback={props.title}>
                      {(href) => (
                        <a
                          href={href()}
                          rel={props.nativeNavigation ? "external" : undefined}
                          class="hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {props.title}
                        </a>
                      )}
                    </Show>
                  </Type>
                </Show>
              </div>
              <Show when={props.artist}>
                {(artist) => (
                  <Type
                    as="p"
                    class="mt-1 truncate text-muted-foreground"
                    variant="caption"
                  >
                    {artist()}
                  </Type>
                )}
              </Show>
            </div>
          </div>
          <div class="relative z-10 col-span-full row-start-2 sm:col-span-1 sm:col-start-2 sm:self-start">
            {props.children}
          </div>
        </div>
      </div>
    </div>
  );
}
