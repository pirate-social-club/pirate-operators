// The song's cover: the picture in the recording, or one the author adds.

import { createSignal, onCleanup, Show } from "solid-js";

import { IconImage, IconPlus, IconX, Type, cn } from "../../design-system.ts";
import { CoverError, prepareCover } from "../community-song-cover.ts";
import { FieldLabel } from "../reference/src/features/posts/post-composer/fields.tsx";
import { createObjectUrl } from "../reference/src/features/posts/post-composer/media-hooks.ts";

export function CoverField(props: {
  file: File | null;
  locked: boolean;
  /** The picture has a column of its own, on a computer. */
  large?: boolean;
  onChange: (file: File | null) => void;
  /** A chosen picture is still being made ready; the one before it is still in place. */
  onPreparing: (preparing: boolean) => void;
}) {
  const preview = createObjectUrl(() => props.file);
  const [error, setError] = createSignal<string | null>(null);
  let input: HTMLInputElement | undefined;
  let choice = 0;
  onCleanup(() => {
    choice++;
    props.onPreparing(false);
  });
  async function choose(file: File | undefined) {
    if (!file || props.locked) return;
    const current = ++choice;
    setError(null);
    props.onPreparing(true);
    try {
      const cover = await prepareCover(file);
      if (current === choice && !props.locked) props.onChange(cover);
    } catch (failure) {
      if (current === choice && failure instanceof CoverError)
        setError(failure.message);
    } finally {
      if (current === choice) props.onPreparing(false);
    }
  }
  return (
    <section class={cn("shrink-0", props.large ? "w-40 lg:w-60" : "w-[104px]")}>
      <FieldLabel htmlFor="song-cover" label="Cover" />
      <Show
        when={props.file}
        fallback={
          <button
            aria-label="Add cover art"
            class="grid aspect-square w-full cursor-pointer place-items-center rounded-[var(--radius-2xl)] border border-dashed border-input bg-card text-foreground transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            disabled={props.locked}
            onClick={() => input?.click()}
            type="button"
          >
            <IconPlus aria-hidden="true" class={props.large ? "size-6" : "size-5"} />
          </button>
        }
      >
        <div class="relative aspect-square w-full">
          <button
            aria-label="Replace cover art"
            class="grid size-full cursor-pointer place-items-center overflow-hidden rounded-[var(--radius-2xl)] border-0 bg-card p-0 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
            disabled={props.locked}
            onClick={() => input?.click()}
            type="button"
          >
            <Show when={preview()} fallback={<IconImage class="size-6" />}>
              {(url) => (
                <img alt="" class="size-full object-cover" data-cover-preview src={url()} />
              )}
            </Show>
          </button>
          <Show when={!props.locked}>
            <button
              aria-label="Remove cover art"
              class="absolute bottom-1.5 end-1.5 grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-background/80 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                choice++;
                setError(null);
                props.onPreparing(false);
                props.onChange(null);
              }}
              type="button"
            >
              <IconX class="size-4" />
            </button>
          </Show>
        </div>
      </Show>
      <Show when={error()}>
        {(message) => (
          <div aria-live="polite" class="mt-2" role="alert">
            <Type as="p" class="text-destructive-text" variant="caption">
              {message()}
            </Type>
          </div>
        )}
      </Show>
      <input
        accept="image/jpeg,image/png,image/webp"
        aria-label="Upload cover art"
        class="sr-only"
        disabled={props.locked}
        id="song-cover"
        onChange={(event) => {
          void choose(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
        ref={input}
        type="file"
      />
    </section>
  );
}
