import { Show } from "solid-js";
import {
  Checkbox,
  CheckboxLabel,
  FormNote,
  IconImage,
  IconX,
  Type,
} from "../../design-system.ts";
import { profileMediaUrl } from "../reference/profile-layout.tsx";
import type { createProfileMedia } from "./profile-media.ts";

type Media = ReturnType<typeof createProfileMedia>;

// Member version of the community identity picker, with the profile's own
// initial, same-origin saved images and explicit publication consent.
export function ProfileMediaField(props: {
  media: Media;
  available: boolean;
  locked: boolean;
  name: string;
  avatarRef: string | null;
  coverRef: string | null;
}) {
  const { avatar, cover } = props.media;
  const saved = (ref: string | null) =>
    profileMediaUrl(
      ref,
      typeof location === "undefined" ? undefined : location.origin,
    );
  const currentAvatar = () =>
    avatar.draft() === undefined && saved(props.avatarRef);
  const currentCover = () =>
    cover.draft() === undefined && saved(props.coverRef);
  const hasAvatar = () => !!(avatar.draft() || currentAvatar());
  const hasCover = () => !!(cover.draft() || currentCover());
  let avatarInput: HTMLInputElement | undefined;
  let coverInput: HTMLInputElement | undefined;

  const picker = (
    slot: "avatar" | "cover",
    ref: (input: HTMLInputElement) => void,
  ) => (
    <input
      ref={ref}
      type="file"
      hidden
      accept="image/jpeg,image/png,image/webp"
      aria-label={`Upload ${slot}`}
      disabled={props.locked}
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file && !props.locked) void props.media[slot].choose(file);
      }}
    />
  );

  return (
    <section
      aria-label="Profile media"
      data-profile-media-capability={
        props.available ? "available" : "unavailable"
      }
      class="flex flex-col gap-3 border-t border-border-soft pt-4"
    >
      <Type as="h4" variant="body-strong">
        Avatar and cover
      </Type>
      <Show
        when={props.available}
        fallback={
          <FormNote>
            Avatar and cover image uploads are unavailable in this community.
          </FormNote>
        }
      >
        {picker("avatar", (node) => (avatarInput = node))}
        {picker("cover", (node) => (coverInput = node))}
      </Show>

      <Show when={props.available || props.avatarRef || props.coverRef}>
        <div class="relative pb-10">
          <div
            class={`relative aspect-[3/1] w-full overflow-hidden rounded-2xl border ${hasCover() ? "border-border-soft bg-card" : "border-dashed border-input bg-background"}`}
          >
            <Show when={currentCover()}>
              {(src) => (
                <img
                  src={src()}
                  alt="Current cover"
                  class="size-full object-cover"
                />
              )}
            </Show>
            {cover.draft()?.canvas}
            <Show when={props.available}>
              <button
                type="button"
                class="absolute inset-0 flex cursor-pointer items-center justify-center gap-2 rounded-2xl text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                aria-label={hasCover() ? "Change cover" : "Add cover"}
                disabled={props.locked}
                onClick={() => coverInput?.click()}
              >
                <Show when={!hasCover()}>
                  <IconImage class="size-5" />
                  Add cover
                </Show>
              </button>
            </Show>
            <Show when={hasCover()}>
              <button
                type="button"
                class="absolute end-3 top-3 grid size-10 cursor-pointer place-items-center rounded-full bg-background/85 text-foreground hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
                disabled={props.locked}
                onClick={() => cover.reset(null)}
              >
                <IconX class="size-5" />
                <span class="sr-only">Remove cover</span>
              </button>
            </Show>
          </div>
          <button
            type="button"
            aria-label={hasAvatar() ? "Change avatar" : "Add avatar"}
            disabled={props.locked || !props.available}
            class="absolute bottom-0 start-5 rounded-full ring-4 ring-background enabled:cursor-pointer focus-visible:ring-ring"
            onClick={() => avatarInput?.click()}
          >
            <span class="grid size-20 place-items-center overflow-hidden rounded-full bg-secondary text-2xl font-semibold">
              <Show when={currentAvatar()}>
                {(src) => (
                  <img
                    src={src()}
                    alt="Current avatar"
                    class="size-full object-cover"
                  />
                )}
              </Show>
              {avatar.draft()?.canvas}
              <Show when={!hasAvatar()}>
                {props.name.trim().slice(0, 1).toUpperCase()}
              </Show>
            </span>
            <Show when={props.available}>
              <span class="absolute bottom-0 end-0 grid size-7 place-items-center rounded-full border-2 border-background bg-secondary">
                <IconImage class="size-4" />
              </span>
            </Show>
          </button>
          <Show when={hasAvatar()}>
            <button
              type="button"
              class="absolute bottom-0 start-[7.25rem] h-10 cursor-pointer text-sm font-medium text-primary-text hover:underline"
              disabled={props.locked}
              onClick={() => avatar.reset(null)}
            >
              Remove avatar
            </button>
          </Show>
        </div>
      </Show>

      <Show when={props.avatarRef && avatar.draft() === null}>
        <Type variant="caption">
          Avatar will be removed on save.{" "}
          <button
            type="button"
            class="text-primary-text underline"
            disabled={props.locked}
            onClick={() => avatar.reset()}
          >
            Keep avatar
          </button>
        </Type>
      </Show>
      <Show when={props.coverRef && cover.draft() === null}>
        <Type variant="caption">
          Cover will be removed on save.{" "}
          <button
            type="button"
            class="text-primary-text underline"
            disabled={props.locked}
            onClick={() => cover.reset()}
          >
            Keep cover
          </button>
        </Type>
      </Show>
      <Show when={props.media.busy()}>
        <Type role="status" variant="caption">
          Preparing image…
        </Type>
      </Show>
      <Show when={avatar.error()}>
        <Type role="alert" class="text-destructive-text">
          {avatar.error()}
        </Type>
      </Show>
      <Show when={cover.error()}>
        <Type role="alert" class="text-destructive-text">
          {cover.error()}
        </Type>
      </Show>
      <Show when={props.media.selected()}>
        <Checkbox
          checked={props.media.consent()}
          onChange={props.media.setConsent}
          disabled={props.locked || props.media.busy()}
        >
          <CheckboxLabel>
            I agree to make each full image public when I save my profile.
          </CheckboxLabel>
        </Checkbox>
      </Show>
    </section>
  );
}
