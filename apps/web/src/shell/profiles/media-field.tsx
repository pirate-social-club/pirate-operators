import { createMemberPicture } from "../../live/member-picture.ts";
import { Show } from "solid-js";
import {
  FormNote,
  IconCamera,
  Type,
} from "../../design-system.ts";
import { profileMediaUrl } from "../reference/profile-layout.tsx";
import { editProfileText } from "./edit-profile-locale.ts";
import type { createProfileMedia } from "./profile-media.ts";

type Media = ReturnType<typeof createProfileMedia>;

// Member version of the community identity picker, with the profile's own
// initial, same-origin saved images.
export function ProfileMediaField(props: {
  media: Media;
  available: boolean;
  locked: boolean;
  /** The community refused a saved picture, so it can be taken away. */
  removable: boolean;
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
  const savedAvatar = createMemberPicture(() => props.avatarRef ?? undefined);
  const savedCover = createMemberPicture(() => props.coverRef ?? undefined);
  const currentAvatar = () =>
    avatar.draft() === undefined && saved(savedAvatar() ?? null);
  const currentCover = () =>
    cover.draft() === undefined && saved(savedCover() ?? null);
  // A preview may fail. Only an explicit removal drops a stored reference.
  const hasAvatar = () => avatar.draft() === undefined ? !!props.avatarRef : !!avatar.draft();
  const hasCover = () => cover.draft() === undefined ? !!props.coverRef : !!cover.draft();
  let avatarInput: HTMLInputElement | undefined;
  let coverInput: HTMLInputElement | undefined;

  const text = editProfileText;
  const picker = (
    slot: "avatar" | "cover",
    ref: (input: HTMLInputElement) => void,
  ) => (
    <input
      ref={ref}
      type="file"
      hidden
      accept="image/jpeg,image/png,image/webp"
      aria-label={text(slot === "avatar" ? "uploadAvatar" : "uploadCover")}
      disabled={props.locked}
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file && !props.locked) void props.media[slot].choose(file);
      }}
    />
  );
  const textButton = (label: string, run: () => void) => (
    <button
      type="button"
      class="text-primary-text underline"
      disabled={props.locked}
      onClick={run}
    >
      {label}
    </button>
  );

  return (
    <section
      aria-label={text("media")}
      data-profile-media-capability={
        props.available ? "available" : "unavailable"
      }
      class="flex flex-col gap-3"
    >
      <Show
        when={props.available}
        fallback={<FormNote>{text("mediaUnavailable")}</FormNote>}
      >
        {picker("avatar", (node) => (avatarInput = node))}
        {picker("cover", (node) => (coverInput = node))}
      </Show>

      <Show when={props.available || props.avatarRef || props.coverRef}>
        <div class="relative pb-11">
          <div class="relative h-32 w-full overflow-hidden rounded-xl bg-secondary md:h-40">
            <Show when={currentCover()}>
              {(src) => (
                <img
                  src={src()}
                  alt={text("currentCover")}
                  class="size-full object-cover"
                />
              )}
            </Show>
            {cover.draft()?.canvas}
            <Show when={props.available}>
              <button
                type="button"
                class="absolute bottom-3 end-3 grid size-9 cursor-pointer place-items-center rounded-full bg-black/60 text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={text(hasCover() ? "changeCover" : "addCover")}
                disabled={props.locked}
                onClick={() => coverInput?.click()}
              >
                <IconCamera class="size-[18px]" />
              </button>
            </Show>
          </div>
          <button
            type="button"
            aria-label={text(hasAvatar() ? "changeAvatar" : "addAvatar")}
            disabled={props.locked || !props.available}
            class="absolute bottom-0 start-4 rounded-full ring-4 ring-background enabled:cursor-pointer focus-visible:ring-ring"
            onClick={() => avatarInput?.click()}
          >
            <span class="grid size-20 place-items-center overflow-hidden rounded-full bg-secondary text-2xl font-semibold">
              <Show when={currentAvatar()}>
                {(src) => (
                  <img
                    src={src()}
                    alt={text("currentAvatar")}
                    class="size-full object-cover"
                  />
                )}
              </Show>
              {avatar.draft()?.canvas}
              <Show when={!avatar.draft() && !currentAvatar()}>
                {props.name.trim().slice(0, 1).toUpperCase()}
              </Show>
            </span>
            <Show when={props.available}>
              <span class="absolute -bottom-1 -end-1 grid size-8 place-items-center rounded-full border-2 border-background bg-secondary">
                <IconCamera class="size-4" />
              </span>
            </Show>
          </button>
        </div>
      </Show>

      <Show when={props.removable && (hasAvatar() || hasCover())}>
        <div class="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          <Show when={hasAvatar()}>
            {textButton(text("removeAvatar"), () => avatar.reset(null))}
          </Show>
          <Show when={hasCover()}>
            {textButton(text("removeCover"), () => cover.reset(null))}
          </Show>
        </div>
      </Show>
      <Show when={props.avatarRef && avatar.draft() === null}>
        <Type variant="caption">
          {text("avatarRemoved")}{" "}
          {textButton(text("keepAvatar"), () => avatar.reset())}
        </Type>
      </Show>
      <Show when={props.coverRef && cover.draft() === null}>
        <Type variant="caption">
          {text("coverRemoved")}{" "}
          {textButton(text("keepCover"), () => cover.reset())}
        </Type>
      </Show>
      <Show when={props.media.busy()}>
        <Type role="status" variant="caption">
          {text("preparing")}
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
    </section>
  );
}
