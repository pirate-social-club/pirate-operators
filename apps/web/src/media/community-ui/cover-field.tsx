// The song's cover: the picture in the recording, or one the author adds.

import { createSignal, onCleanup, Show } from "solid-js";

import { IconImage, IconX, Type } from "../../design-system.ts";
import { CoverError, prepareCover } from "../community-song-cover.ts";
import { FieldLabel } from "../reference/src/features/posts/post-composer/fields.tsx";
import { createObjectUrl } from "../reference/src/features/posts/post-composer/media-hooks.ts";

export function CoverField(props: {
  file: File | null;
  /** The picture came out of the recording. */
  embedded: boolean;
  locked: boolean;
  onChange: (file: File | null) => void;
}) {
  const preview = createObjectUrl(() => props.file);
  const [error, setError] = createSignal<string | null>(null);
  let input: HTMLInputElement | undefined;
  let choice = 0;
  onCleanup(() => choice++);
  async function choose(file: File | undefined) {
    if (!file || props.locked) return;
    const current = ++choice;
    setError(null);
    try {
      const cover = await prepareCover(file);
      if (current === choice && !props.locked) props.onChange(cover);
    } catch (failure) {
      if (current === choice && failure instanceof CoverError)
        setError(failure.message);
    }
  }
  return (
    <section>
      <FieldLabel htmlFor="song-cover" label="Cover art" />
      <Show
        when={props.file}
        fallback={
          <button
            class="flex h-14 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--radius-lg)] border border-dashed border-input bg-background px-3 text-base text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            disabled={props.locked}
            onClick={() => input?.click()}
            type="button"
          >
            <IconImage class="size-5 shrink-0" />
            <span class="truncate">Add cover art</span>
          </button>
        }
      >
        {(file) => (
          <div class="flex min-h-16 w-full items-center gap-3 rounded-[var(--radius-lg)] border border-border-soft bg-card px-4 py-3">
            <button
              aria-label="Replace cover art"
              class="flex min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-start text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
              disabled={props.locked}
              onClick={() => input?.click()}
              type="button"
            >
              <span class="grid size-12 shrink-0 place-items-center overflow-hidden rounded-[var(--radius-md)] bg-background text-muted-foreground">
                <Show when={preview()} fallback={<IconImage class="size-6" />}>
                  {(url) => (
                    <img
                      alt=""
                      class="size-full object-cover"
                      data-cover-preview
                      src={url()}
                    />
                  )}
                </Show>
              </span>
              <span class="min-w-0">
                <Type as="span" class="block truncate" variant="body-strong">
                  {props.embedded ? "From the audio file" : file().name}
                </Type>
                <Show when={!props.locked}>
                  <Type
                    as="span"
                    class="block truncate text-muted-foreground"
                    variant="body"
                  >
                    Replace
                  </Type>
                </Show>
              </span>
            </button>
            <Show when={!props.locked}>
              <button
                aria-label="Remove cover art"
                class="grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  choice++;
                  setError(null);
                  props.onChange(null);
                }}
                type="button"
              >
                <IconX class="size-5" />
              </button>
            </Show>
          </div>
        )}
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
