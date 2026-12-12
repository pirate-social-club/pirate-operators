import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { OwnerProfile } from "../../../../../packages/community-profile/contracts.ts";
import {
  Button,
  FormFieldLabel,
  FormNote,
  FormSectionHeading,
  Input,
  Textarea,
  Type,
} from "../../design-system.ts";
import { profileMediaUrl } from "../reference/profile-layout.tsx";
import type { CommunityProfileIntegration } from "./integration.ts";

const MAX_DISPLAY_NAME = 80;
const MAX_BIO = 2000;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

export type ValidatedProfileDraft =
  | {
      ok: true;
      displayName: string | null;
      bio: string | null;
    }
  | {
      ok: false;
      error: string;
    };

/** Matches packages/community-profile/validation.ts text rules before PUT. */
export function validateProfileMetadataDraft(draft: {
  displayName: string;
  bio: string;
}): ValidatedProfileDraft {
  const trimmedName = draft.displayName.trim();
  const trimmedBio = draft.bio.trim();

  if (trimmedName.length > 0) {
    if (CONTROL_CHAR_RE.test(trimmedName)) {
      return {
        ok: false,
        error: "Display name contains unsupported characters.",
      };
    }
    if ([...trimmedName].length > MAX_DISPLAY_NAME) {
      return {
        ok: false,
        error: `Display name must be ${MAX_DISPLAY_NAME} characters or fewer.`,
      };
    }
  }

  if (trimmedBio.length > 0) {
    if (CONTROL_CHAR_RE.test(trimmedBio)) {
      return {
        ok: false,
        error: "Bio contains unsupported characters.",
      };
    }
    if ([...trimmedBio].length > MAX_BIO) {
      return {
        ok: false,
        error: `Bio must be ${MAX_BIO} characters or fewer.`,
      };
    }
  }

  return {
    ok: true,
    displayName: trimmedName.length > 0 ? trimmedName : null,
    bio: trimmedBio.length > 0 ? trimmedBio : null,
  };
}

export interface CommunityProfileEditorProps {
  integration: CommunityProfileIntegration;
  owner: OwnerProfile;
  onClose: () => void;
  onSaved?: () => void;
}

/**
 * Safe owner metadata editor backed by PUT /api/profile/owner via ProfileController.
 * Keeps publicMedia=false unsupported (no upload inputs or arbitrary URL fields),
 * while displaying any existing same-origin media and allowing explicit clearing to null.
 */
export function CommunityProfileEditor(props: CommunityProfileEditorProps) {
  const initial = untrack(() => props.owner.profile);
  const [displayName, setDisplayName] = createSignal(initial.displayName ?? "");
  const [bio, setBio] = createSignal(initial.bio ?? "");
  const [clearAvatar, setClearAvatar] = createSignal(false);
  const [clearCover, setClearCover] = createSignal(false);
  const [validationError, setValidationError] = createSignal("");
  const [savedNotice, setSavedNotice] = createSignal("");

  let active = true;
  onCleanup(() => {
    active = false;
  });
  let trackedRevision = initial.revision;
  let trackedAuthor = initial.authorId;

  createEffect(
    () =>
      [
        props.owner.profile.authorId,
        props.owner.profile.revision,
        props.owner.profile.displayName,
        props.owner.profile.bio,
        props.owner.profile.avatarRef,
        props.owner.profile.coverRef,
      ] as const,
    ([authorId, revision, nextName, nextBio]) => {
      if (authorId !== trackedAuthor || revision !== trackedRevision) {
        trackedAuthor = authorId;
        trackedRevision = revision;
        setDisplayName(nextName ?? "");
        setBio(nextBio ?? "");
        setClearAvatar(false);
        setClearCover(false);
        setValidationError("");
      }
    },
  );

  const mutation = () => props.integration.state().mutation;
  const saving = () => mutation() === "saving";
  const unknownOutcome = () => mutation() === "unknown";
  const conflictOutcome = () => mutation() === "conflict";
  const locked = () => saving() || unknownOutcome();

  const servingOrigin = () =>
    typeof location === "undefined" ? undefined : location.origin;

  const existingAvatarUrl = () =>
    profileMediaUrl(props.owner.profile.avatarRef, servingOrigin());
  const existingCoverUrl = () =>
    profileMediaUrl(props.owner.profile.coverRef, servingOrigin());

  const checkSavedRevision = (previousRevision: number) => {
    const controller = props.integration.controller();
    const current = controller?.state;
    if (
      active &&
      current &&
      current.mutation === "idle" &&
      current.view.kind === "ready" &&
      current.view.owner.profile.revision > previousRevision
    ) {
      setSavedNotice("Profile saved.");
      props.onSaved?.();
    }
  };

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (locked()) return;
    setValidationError("");
    setSavedNotice("");

    const validated = validateProfileMetadataDraft({
      displayName: displayName(),
      bio: bio(),
    });
    if (!validated.ok) {
      setValidationError(validated.error);
      return;
    }

    const controller = props.integration.controller();
    if (!controller || controller.hasPending) {
      setValidationError(
        "A previous profile save is still pending confirmation.",
      );
      return;
    }

    const previousRevision = props.owner.profile.revision;
    try {
      await controller.save({
        displayName: validated.displayName,
        bio: validated.bio,
        avatarRef: clearAvatar() ? null : props.owner.profile.avatarRef,
        coverRef: clearCover() ? null : props.owner.profile.coverRef,
      });
      checkSavedRevision(previousRevision);
    } catch {
      if (active) {
        setValidationError("Profile could not be saved right now.");
      }
    }
  };

  const handleRetryStatus = async () => {
    const controller = props.integration.controller();
    if (!controller || saving()) return;
    setValidationError("");
    setSavedNotice("");
    const previousRevision = props.owner.profile.revision;
    await controller.retry();
    checkSavedRevision(previousRevision);
  };

  const handleReloadProfile = async () => {
    const controller = props.integration.controller();
    if (!controller || saving()) return;
    setValidationError("");
    setSavedNotice("");
    await controller.load();
  };

  return (
    <form
      data-profile-editor
      class="flex flex-col gap-5 py-4"
      onSubmit={(event) => void handleSubmit(event)}
      novalidate
    >
      <FormSectionHeading
        title="Edit profile"
        description="Display name and bio are visible on your public community profile."
      />

      <div class="flex flex-col gap-2">
        <FormFieldLabel
          htmlFor="profile-display-name"
          label="Display name"
          counter={`${[...displayName().trim()].length}/${MAX_DISPLAY_NAME}`}
        />
        <Input
          id="profile-display-name"
          name="displayName"
          type="text"
          value={displayName()}
          disabled={locked()}
          placeholder="Public display name"
          onInput={(event) => {
            setDisplayName(event.currentTarget.value);
            setValidationError("");
            setSavedNotice("");
          }}
        />
      </div>

      <div class="flex flex-col gap-2">
        <FormFieldLabel
          htmlFor="profile-bio"
          label="Bio"
          counter={`${[...bio().trim()].length}/${MAX_BIO}`}
        />
        <Textarea
          id="profile-bio"
          name="bio"
          value={bio()}
          disabled={locked()}
          placeholder="Short public bio"
          onInput={(event) => {
            setBio(event.currentTarget.value);
            setValidationError("");
            setSavedNotice("");
          }}
        />
      </div>

      <section
        aria-label="Profile media"
        data-profile-media-capability={
          props.owner.capabilities.publicMedia ? "available" : "unavailable"
        }
        class="flex flex-col gap-3 border-t border-border-soft pt-4"
      >
        <Type as="h4" variant="body-strong">
          Avatar and cover
        </Type>

        <Show when={!props.owner.capabilities.publicMedia}>
          <FormNote>
            Avatar and cover image uploads are unavailable in this community.
          </FormNote>
        </Show>

        <Show when={props.owner.profile.avatarRef}>
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-3">
              <Show when={!clearAvatar() && existingAvatarUrl()}>
                {(src) => (
                  <img
                    src={src()}
                    alt="Current avatar"
                    class="size-12 rounded-full object-cover"
                  />
                )}
              </Show>
              <Type variant="caption">
                {clearAvatar()
                  ? "Avatar will be removed on save."
                  : "Current avatar"}
              </Type>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={locked()}
              onClick={() => {
                setClearAvatar((value) => !value);
                setSavedNotice("");
              }}
            >
              {clearAvatar() ? "Keep avatar" : "Remove avatar"}
            </Button>
          </div>
        </Show>

        <Show when={props.owner.profile.coverRef}>
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-3">
              <Show when={!clearCover() && existingCoverUrl()}>
                {(src) => (
                  <img
                    src={src()}
                    alt="Current cover"
                    class="h-10 w-20 rounded object-cover"
                  />
                )}
              </Show>
              <Type variant="caption">
                {clearCover()
                  ? "Cover will be removed on save."
                  : "Current cover"}
              </Type>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={locked()}
              onClick={() => {
                setClearCover((value) => !value);
                setSavedNotice("");
              }}
            >
              {clearCover() ? "Keep cover" : "Remove cover"}
            </Button>
          </div>
        </Show>
      </section>

      <Show when={validationError()}>
        <Type role="alert" class="text-destructive-text">
          {validationError()}
        </Type>
      </Show>

      <Show when={unknownOutcome()}>
        <div class="flex flex-col gap-3">
          <Type role="alert" class="text-destructive-text">
            Your previous save could not be confirmed. Check save status before
            making more changes.
          </Type>
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={saving()}
              onClick={() => void handleRetryStatus()}
            >
              Check save status
            </Button>
          </div>
        </div>
      </Show>

      <Show when={conflictOutcome()}>
        <div class="flex flex-col gap-3">
          <Type role="alert" class="text-destructive-text">
            Your profile changed or the update was rejected. Reload your profile
            to continue.
          </Type>
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={saving()}
              onClick={() => void handleReloadProfile()}
            >
              Reload profile
            </Button>
          </div>
        </div>
      </Show>

      <Show when={savedNotice()}>
        <Type role="status" class="text-muted-foreground">
          {savedNotice()}
        </Type>
      </Show>

      <div class="flex flex-wrap items-center gap-3 pt-1">
        <Button type="submit" disabled={locked()}>
          {saving() ? "Saving…" : "Save profile"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={saving()}
          onClick={() => {
            active = false;
            props.onClose();
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
