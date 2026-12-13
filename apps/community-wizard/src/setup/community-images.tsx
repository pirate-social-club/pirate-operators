// Community avatar and cover, chosen beside the community name. Proposal for
// Paper "Pirate", Community setup page; not yet on the approved board. Plain
// props like the other setup parts: the caller reads and checks the file and
// keeps the preview URL. Nothing here uploads. The picker follows the song
// composer's cover field in apps/web (media/community-ui/cover-field.tsx).
import { createUniqueId, Show } from "solid-js";
import { CommunityAvatar, IconImage, IconX, cn } from "../design-system.ts";
import { SetupAction, SetupField, SetupHeading, SetupShell } from "./setup-shell.tsx";

export type CommunityImageKind = "avatar" | "cover";
export type CommunityImageError = "type" | "size" | "unreadable" | "prepare";

/** Same refusals and limits as a song's cover. */
export const COMMUNITY_IMAGE_ERRORS: Record<CommunityImageError, string> = {
  type: "Choose a JPEG, PNG or WebP image.",
  size: "Choose an image up to 10 MB.",
  prepare: "This browser couldn’t prepare that image. Try another image or browser.",
  unreadable: "That image couldn’t be read. Choose another.",
};
export const COMMUNITY_IMAGE_TYPES = "image/jpeg,image/png,image/webp";
export const COMMUNITY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export interface CommunityImagesProps {
  /** The community name as typed; shown beside the avatar. */
  name: string;
  /** Seeds the generated initials until an avatar is chosen. */
  communityId?: string;
  avatarSrc?: string;
  coverSrc?: string;
  onChoose?: (kind: CommunityImageKind, file: File) => void;
  onRemove?: (kind: CommunityImageKind) => void;
  error?: { kind: CommunityImageKind; reason: CommunityImageError };
}

export function CommunityImagesField(props: CommunityImagesProps) {
  const id = createUniqueId();
  let avatarInput: HTMLInputElement | undefined;
  let coverInput: HTMLInputElement | undefined;
  const failed = (kind: CommunityImageKind) => props.error?.kind === kind;
  const input = (kind: CommunityImageKind, ref: (el: HTMLInputElement) => void) => (
    <input
      accept={COMMUNITY_IMAGE_TYPES}
      aria-label={kind === "avatar" ? "Upload avatar" : "Upload cover"}
      class="sr-only"
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) props.onChoose?.(kind, file);
      }}
      ref={ref}
      tabindex={-1}
      type="file"
    />
  );
  return (
    <section aria-labelledby={`${id}-label`} class="flex flex-col gap-2">
      <span class="text-sm font-medium leading-5" id={`${id}-label`}>
        Avatar and cover
      </span>
      <div class="relative pb-10">
        <div
          class={cn(
            "relative aspect-[3/1] w-full overflow-hidden rounded-2xl border",
            props.coverSrc ? "border-border-soft bg-card" : "border-dashed border-input bg-background",
            failed("cover") && "border-destructive",
          )}
        >
          <Show when={props.coverSrc}>
            {(src) => <img alt="" class="size-full object-cover" data-cover-preview src={src()} />}
          </Show>
          <button
            aria-label={props.coverSrc ? "Change cover" : "Add cover"}
            class={cn(
              "absolute inset-0 flex cursor-pointer items-center justify-center rounded-2xl text-base text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.coverSrc ? "hover:bg-black/10" : "hover:text-foreground",
            )}
            onClick={() => coverInput?.click()}
            type="button"
          >
            <Show when={!props.coverSrc}>
              <span class="flex items-center gap-2">
                <IconImage class="size-5 shrink-0" />
                Add cover
              </span>
            </Show>
          </button>
          <Show when={props.coverSrc}>
            <button
              aria-label="Remove cover"
              class="absolute end-3 top-3 grid size-10 cursor-pointer place-items-center rounded-full bg-background/85 text-foreground transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => props.onRemove?.("cover")}
              type="button"
            >
              <IconX class="size-5" />
            </button>
          </Show>
        </div>
        <button
          aria-label={props.avatarSrc ? "Change avatar" : "Add avatar"}
          class={cn(
            "absolute bottom-0 start-5 cursor-pointer rounded-full ring-4 ring-background focus-visible:outline-none focus-visible:ring-ring",
            failed("avatar") && "ring-destructive",
          )}
          onClick={() => avatarInput?.click()}
          type="button"
        >
          <CommunityAvatar
            avatarSrc={props.avatarSrc}
            class="size-20 text-2xl"
            communityId={props.communityId ?? "preview"}
            displayName={props.name.trim() || "Community"}
          />
          <span class="absolute -bottom-0.5 -end-0.5 grid size-7 place-items-center rounded-full border-2 border-background bg-secondary text-foreground">
            <IconImage class="size-4" />
          </span>
        </button>
        <div class="absolute bottom-0 end-0 start-[7.25rem] flex h-10 min-w-0 items-center gap-3">
          <span
            class={cn(
              "min-w-0 flex-1 truncate text-base font-semibold leading-6",
              !props.name.trim() && "font-normal text-muted-foreground",
            )}
          >
            {props.name.trim() || "Your community"}
          </span>
          <Show when={props.avatarSrc}>
            <button
              class="shrink-0 cursor-pointer text-sm font-medium text-primary-text hover:underline"
              onClick={() => props.onRemove?.("avatar")}
              type="button"
            >
              Remove avatar
            </button>
          </Show>
        </div>
      </div>
      <Show when={props.error}>
        {(error) => (
          <p class="text-sm leading-5 text-destructive-text" role="alert">
            {COMMUNITY_IMAGE_ERRORS[error().reason]}
          </p>
        )}
      </Show>
      {input("avatar", (el) => (avatarInput = el))}
      {input("cover", (el) => (coverInput = el))}
    </section>
  );
}

export interface NameImagesPageProps {
  value: string;
  onInput?: (value: string) => void;
  onContinue?: () => void;
  busy?: boolean;
  error?: "empty" | "long";
  disabled?: boolean;
  consent?: { checked: boolean; onChange: (checked: boolean) => void };
  images: Omit<CommunityImagesProps, "name">;
}

/** The name step with the optional avatar and cover beside the name. */
export function NameImagesPage(props: NameImagesPageProps) {
  return (
    <SetupShell step="name">
      <SetupHeading title="Name your community" />
      <SetupField
        disabled={props.busy}
        error={props.error === "long" ? "Use up to 63 characters." : props.error && "Enter a name."}
        label="Community name"
        onInput={props.onInput}
        value={props.value}
      />
      <CommunityImagesField {...props.images} name={props.value} />
      <Show when={props.consent}>
        {(consent) => (
          <label class="flex items-start gap-2 text-sm leading-5">
            <input
              type="checkbox"
              class="mt-1"
              disabled={props.busy}
              checked={consent().checked}
              onChange={(event) => consent().onChange(event.currentTarget.checked)}
            />
            I agree to show these images publicly on the installed community.
          </label>
        )}
      </Show>
      <SetupAction label="Continue" disabled={props.disabled} loading={props.busy} onClick={props.onContinue} />
    </SetupShell>
  );
}

/** The community as another service shows it, such as its Telegram bot. */
export function CommunityIdentityCard(props: {
  label: string;
  name: string;
  communityId?: string;
  avatarSrc?: string;
  detail?: string;
}) {
  return (
    <section aria-label={props.label} class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4">
      <span aria-hidden="true">
        <CommunityAvatar
          avatarSrc={props.avatarSrc}
          communityId={props.communityId ?? "preview"}
          displayName={props.name}
          size="md"
        />
      </span>
      <span class="min-w-0 flex-1">
        <span class="block truncate text-base font-semibold leading-6">{props.name}</span>
        <Show when={props.detail}>
          <span class="block truncate text-sm leading-5 text-muted-foreground">{props.detail}</span>
        </Show>
      </span>
    </section>
  );
}
