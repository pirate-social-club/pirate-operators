import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type {
  OwnerProfile,
  PublicProfile,
} from "../../../../../packages/community-profile/contracts.ts";
import {
  Button,
  FormFieldLabel,
  FormNote,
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

type HiddenReturnField = "display name" | "bio" | "avatar" | "cover";

function hiddenReturnFields(profile: PublicProfile): HiddenReturnField[] {
  if (profile.returnHeld !== true) return [];
  const fields: HiddenReturnField[] = [];
  // Server holds display_name and bio under one text-hold key; when either is
  // visible on the owner read, text is not held.
  if (profile.displayName === null && profile.bio === null) {
    fields.push("display name", "bio");
  }
  if (profile.avatarRef === null) fields.push("avatar");
  if (profile.coverRef === null) fields.push("cover");
  return fields;
}

function formatFieldList(fields: readonly string[]): string {
  if (fields.length === 0) return "";
  if (fields.length === 1) return fields[0]!;
  return `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;
}

function returnHeldWarningCopy(fields: readonly HiddenReturnField[]): string {
  const list = formatFieldList(fields);
  if (fields.length === 0) {
    return "This community came back from a copy. Saving replaces your restored profile on this server.";
  }
  if (fields.length === 1) {
    return `This community came back from a copy. Any restored ${list} is hidden and appears blank here. Saving replaces that hidden ${list} and clears it if left blank.`;
  }
  return `This community came back from a copy. Any restored ${list} are hidden and appear blank here. Saving replaces those hidden fields and clears any you leave blank.`;
}

function returnReplaceConfirmCopy(
  fields: readonly HiddenReturnField[],
  filled: {
    displayName: boolean;
    bio: boolean;
    avatar: boolean;
    cover: boolean;
  },
): { title: string; body: string } {
  if (fields.length === 0) {
    return {
      title: "Replace restored profile?",
      body: "Saving will replace your restored profile on this server.",
    };
  }
  const isFilled = (field: HiddenReturnField) =>
    field === "display name"
      ? filled.displayName
      : field === "bio"
        ? filled.bio
        : field === "avatar"
          ? filled.avatar
          : filled.cover;
  const replaced = fields.filter(isFilled);
  const cleared = fields.filter((field) => !isFilled(field));
  const title =
    fields.length === 1
      ? `Replace hidden ${fields[0]}?`
      : "Replace hidden profile fields?";
  if (replaced.length > 0 && cleared.length > 0) {
    return {
      title,
      body: `Saving will replace any hidden ${formatFieldList(replaced)} with your new ${replaced.length === 1 ? "entry" : "entries"} and clear any hidden ${formatFieldList(cleared)}.`,
    };
  }
  if (cleared.length > 0) {
    return {
      title,
      body: `Saving will clear any hidden ${formatFieldList(cleared)}.`,
    };
  }
  return {
    title,
    body: `Saving will replace any hidden ${formatFieldList(replaced)} with your new ${replaced.length === 1 ? "entry" : "entries"}.`,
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
  const [confirmingReplace, setConfirmingReplace] = createSignal(false);

  const media = createProfileMedia(() => {
    setSavedNotice("");
    setConfirmingReplace(false);
  });
  let active = true;
  onCleanup(() => {
    active = false;
  });
  let trackedRevision = initial.revision;
  let trackedAuthor = initial.authorId;
  let trackedReturnHeld = initial.returnHeld === true;
  let trackedHiddenKey = hiddenReturnFields(initial).join(",");

  createEffect(
    () =>
      [
        props.owner.profile.authorId,
        props.owner.profile.revision,
        props.owner.profile.displayName,
        props.owner.profile.bio,
        props.owner.profile.avatarRef,
        props.owner.profile.coverRef,
        props.owner.profile.returnHeld === true,
        hiddenReturnFields(props.owner.profile).join(","),
      ] as const,
    ([authorId, revision, nextName, nextBio, , , nextReturnHeld, nextHiddenKey]) => {
      if (authorId !== trackedAuthor || revision !== trackedRevision) {
        trackedAuthor = authorId;
        trackedRevision = revision;
        trackedReturnHeld = nextReturnHeld;
        trackedHiddenKey = nextHiddenKey;
        setDisplayName(nextName ?? "");
        setBio(nextBio ?? "");
        media.reset();
        setValidationError("");
        setConfirmingReplace(false);
        return;
      }
      if (
        nextReturnHeld !== trackedReturnHeld ||
        nextHiddenKey !== trackedHiddenKey
      ) {
        trackedReturnHeld = nextReturnHeld;
        trackedHiddenKey = nextHiddenKey;
        setConfirmingReplace(false);
      }
    },
  );

  const returnHeld = () => props.owner.profile.returnHeld === true;
  const hiddenFields = () => hiddenReturnFields(props.owner.profile);
  const confirmCopy = () =>
    returnReplaceConfirmCopy(hiddenFields(), {
      displayName: displayName().trim().length > 0,
      bio: bio().trim().length > 0,
      avatar: Boolean(media.avatar.draft()),
      cover: Boolean(media.cover.draft()),
    });

  const mutation = () => props.integration.state().mutation;
  const saving = () => mutation() === "saving";
  const unknownOutcome = () => mutation() === "unknown";
  const conflictOutcome = () => mutation() === "conflict";
  const locked = () => saving() || unknownOutcome() || conflictOutcome();
  const showReplaceConfirm = () =>
    returnHeld() && confirmingReplace() && !locked();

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

  const prepareSave = () => {
    setValidationError("");
    setSavedNotice("");

    const validated = validateProfileMetadataDraft({
      displayName: displayName(),
      bio: bio(),
    });
    if (!validated.ok) {
      setConfirmingReplace(false);
      setValidationError(validated.error);
      return null;
    }

    const controller = props.integration.controller();
    if (!controller || controller.hasPending) {
      setConfirmingReplace(false);
      setValidationError(
        "Still working. You can leave and come back.",
      );
      return null;
    }

    return { validated, controller };
  };

  const executeSave = async (
    validated: Extract<ValidatedProfileDraft, { ok: true }>,
    controller: NonNullable<ReturnType<CommunityProfileIntegration["controller"]>>,
  ) => {
    setConfirmingReplace(false);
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

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!currentEditor() || locked() || media.busy()) return;
    const ready = prepareSave();
    if (!ready) return;
    if (returnHeld()) {
      setConfirmingReplace(true);
      return;
    }
    await executeSave(ready.validated, ready.controller);
  };

  const handleConfirmSave = async () => {
    if (!currentEditor() || locked() || media.busy() || !confirmingReplace()) return;
    const ready = prepareSave();
    if (!ready) return;
    await executeSave(ready.validated, ready.controller);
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

      <Show when={returnHeld()}>
        <div
          data-return-held-warning
          role="note"
          class="rounded-xl border border-border-soft bg-muted px-3 py-2.5"
        >
          <FormNote tone="warning">
            {returnHeldWarningCopy(hiddenFields())}
          </FormNote>
        </div>
      </Show>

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
            setConfirmingReplace(false);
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
            setConfirmingReplace(false);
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

      <Show
        when={showReplaceConfirm()}
        fallback={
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
        }
      >
        <section
          data-return-replace-confirm
          aria-label="Confirm profile replacement"
          class="flex flex-col gap-3 rounded-xl border border-border-soft bg-muted p-3"
        >
          <div class="space-y-1">
            <Type as="p" variant="body-strong">
              {confirmCopy().title}
            </Type>
            <FormNote tone="warning">{confirmCopy().body}</FormNote>
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              disabled={locked() || media.busy()}
              onClick={() => void handleConfirmSave()}
            >
              Replace and save
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={saving()}
              onClick={() => setConfirmingReplace(false)}
            >
              Keep editing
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
        </section>
      </Show>
    </form>
  );
}
