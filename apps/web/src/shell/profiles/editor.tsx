import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { OwnerProfile } from "../../../../../packages/community-profile/contracts.ts";
import {
  Button,
  FormFieldLabel,
  Input,
  Textarea,
  Type,
} from "../../design-system.ts";
import { ProfileMediaField } from "./media-field.tsx";
import { createProfileMedia } from "./profile-media.ts";
import { fallbackUserName } from "../fallback-name.ts";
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
  /** The inline form has a Cancel action. The page supplies its own Back. */
  onClose?: () => void;
  onSaved?: () => void;
}

/**
 * Metadata and images share one revision and one recoverable save.
 * Existing images can still be cleared when uploads are unavailable.
 */
export function CommunityProfileEditor(props: CommunityProfileEditorProps) {
  const initial = untrack(() => props.owner.profile);
  const authority = untrack(() => props.integration.authorityKey());
  const [displayName, setDisplayName] = createSignal(initial.displayName ?? "");
  const [bio, setBio] = createSignal(initial.bio ?? "");
  const [validationError, setValidationError] = createSignal("");
  const [savedNotice, setSavedNotice] = createSignal("");

  const media = createProfileMedia(() => setSavedNotice(""));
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
        media.reset();
        setValidationError("");
      }
    },
  );

  const mutation = () => props.integration.state().mutation;
  const saving = () => mutation() === "saving";
  const unknownOutcome = () => mutation() === "unknown";
  const conflictOutcome = () => mutation() === "conflict";
  const locked = () => saving() || unknownOutcome() || conflictOutcome();

  const currentEditor = () => active && props.integration.authorityKey() === authority;
  const checkSavedRevision = (previousRevision: number) => {
    const controller = props.integration.controller();
    const current = controller?.state;
    if (
      currentEditor() &&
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
    if (!currentEditor() || locked() || media.busy()) return;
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
        "Still working. You can leave and come back.",
      );
      return;
    }

    const previousRevision = props.owner.profile.revision;
    try {
      await controller.save({
        displayName: validated.displayName,
        bio: validated.bio,
        ...media.fields(
          props.owner.profile,
          props.owner.capabilities.publicMedia,
        ),
      });
      checkSavedRevision(previousRevision);
    } catch {
      if (currentEditor()) {
        setValidationError("Couldn’t save. Try again.");
      }
    }
  };

  const handleRetryStatus = async () => {
    const controller = props.integration.controller();
    if (!currentEditor() || !controller || !unknownOutcome()) return;
    setValidationError("");
    setSavedNotice("");
    const previousRevision = props.owner.profile.revision;
    await controller.retry();
    checkSavedRevision(previousRevision);
  };

  const handleReloadProfile = async () => {
    const controller = props.integration.controller();
    if (!currentEditor() || !controller || !conflictOutcome()) return;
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
      <div class="space-y-1">
        <Show when={props.onClose}>
          <Type as="h2" variant="body-strong">
            Edit profile
          </Type>
        </Show>
        <Type as="p" variant="caption">
          Everyone can see your name, bio and pictures.
        </Type>
      </div>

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

      <ProfileMediaField
        media={media}
        locked={locked()}
        available={props.owner.capabilities.publicMedia}
        name={
          displayName().trim() || fallbackUserName(props.owner.profile.authorId)
        }
        avatarRef={props.owner.profile.avatarRef}
        coverRef={props.owner.profile.coverRef}
      />

      <Show when={validationError()}>
        <Type role="alert" class="text-destructive-text">
          {validationError()}
        </Type>
      </Show>

      <Show when={mutation() === "media-unavailable"}>
        <Type role="alert" class="text-destructive-text">
          {props.owner.capabilities.publicMedia
            ? "Remove the unavailable picture or replace it, then save again."
            : "Remove the unavailable picture, then save again."}
        </Type>
      </Show>

      <Show when={unknownOutcome()}>
        <div class="flex flex-col gap-3">
          <Type role="alert" class="text-destructive-text">
            Couldn’t confirm it. Check save status before making more changes.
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
            This changed. Reload to continue.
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
        <Button type="submit" disabled={locked() || media.busy()}>
          {saving() ? "Saving…" : props.onClose ? "Save profile" : "Save"}
        </Button>
        <Show when={props.onClose}>
          <Button
            type="button"
            variant="ghost"
            disabled={saving()}
            onClick={() => {
              active = false;
              props.onClose?.();
            }}
          >
            Cancel
          </Button>
        </Show>
      </div>
    </form>
  );
}
