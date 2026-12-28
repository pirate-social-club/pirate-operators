import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type {
  OwnerProfile,
  PublicProfile,
} from "../../../../../packages/community-profile/contracts.ts";
import {
  ActionFooterShell,
  Button,
  FormFieldLabel,
  FormNote,
  IconButton,
  IconX,
  Input,
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  Textarea,
  Type,
} from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { holdLive, holdTab } from "../../live/live-hold.ts";
import { editProfileText } from "./edit-profile-locale.ts";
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
        error: editProfileText("nameCharacters"),
      };
    }
    if ([...trimmedName].length > MAX_DISPLAY_NAME) {
      return {
        ok: false,
        error: editProfileText("nameLength").replace("{max}", String(MAX_DISPLAY_NAME)),
      };
    }
  }

  if (trimmedBio.length > 0) {
    if (CONTROL_CHAR_RE.test(trimmedBio)) {
      return {
        ok: false,
        error: editProfileText("bioCharacters"),
      };
    }
    if ([...trimmedBio].length > MAX_BIO) {
      return {
        ok: false,
        error: editProfileText("bioLength").replace("{max}", String(MAX_BIO)),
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

const arabicFields: Record<HiddenReturnField, string> = {
  "display name": "الاسم",
  bio: "النبذة",
  avatar: "الصورة الشخصية",
  cover: "الغلاف",
};
const arabicFieldList = (fields: readonly HiddenReturnField[]) =>
  fields.map((field) => arabicFields[field]).join(" و");

function returnHeldWarningCopy(fields: readonly HiddenReturnField[]): string {
  if (liveStatusLocale() === "ar")
    return fields.length === 0
      ? "عاد هذا المجتمع من نسخة محفوظة. سيستبدل الحفظ ملفك الشخصي المستعاد على هذا الخادم."
      : `عاد هذا المجتمع من نسخة محفوظة. المحتوى المستعاد هنا مخفي ويظهر فارغًا: ${arabicFieldList(fields)}. سيستبدله الحفظ، ويمسح ما تتركه فارغًا.`;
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
  const arabic = liveStatusLocale() === "ar";
  if (arabic && fields.length === 0)
    return {
      title: "استبدال الملف الشخصي المستعاد؟",
      body: "سيستبدل الحفظ ملفك الشخصي المستعاد على هذا الخادم.",
    };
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
  if (arabic)
    return {
      title: "استبدال المحتوى المخفي؟",
      body: [
        replaced.length > 0 && `سيستبدل الحفظ المحتوى المخفي بما أدخلته: ${arabicFieldList(replaced)}.`,
        cleared.length > 0 && `سيمسح الحفظ المحتوى المخفي: ${arabicFieldList(cleared)}.`,
      ].filter(Boolean).join(" "),
    };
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
  /** Out of sight while a save that was sent is still being answered. */
  paused: boolean;
  /** Leaves the page. What was typed is gone. */
  onClose: () => void;
  /** Leaves the page while the save goes on. */
  onPause: () => void;
  /** Brings the page back, to ask about what was typed. */
  onResume: () => void;
  onSaved?: () => void;
}

/**
 * Edit profile (Paper BCK-0): a page of its own with one Save. Metadata and
 * images share one revision and one recoverable save. A saved picture that the
 * community can no longer keep can be taken away, so that the save goes through.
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

  /** A save that was sent belongs to this form until it is answered. */
  const sent = () => saving() || unknownOutcome();
  const dirty = () =>
    displayName() !== (props.owner.profile.displayName ?? "") ||
    bio() !== (props.owner.profile.bio ?? "") ||
    media.changed();
  const [asking, setAsking] = createSignal(false);
  let discarded = false;
  const unsaved = () => !discarded && dirty() && !sent();
  const close = () => {
    if (sent()) props.onPause();
    else if (unsaved()) setAsking(true);
    else props.onClose();
  };
  const discard = () => {
    discarded = true;
    active = false;
    setAsking(false);
    props.onClose();
  };
  createEffect(unsaved, (held) => {
    if (!held) {
      setAsking(false);
      return;
    }
    const letTab = holdTab();
    const letPage = holdLive(() => {
      props.onResume();
      setAsking(true);
    }, unsaved);
    return () => {
      letTab();
      letPage();
    };
  });
  let heading: HTMLHeadingElement | undefined;
  createEffect(
    () => props.paused,
    (paused) => {
      if (!paused) queueMicrotask(() => heading?.focus());
    },
  );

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
      setSavedNotice(editProfileText("saved"));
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
        editProfileText("working"),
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
        setValidationError(editProfileText("failed"));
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

  const text = editProfileText;
  return (
    <form
      data-profile-editor
      hidden={props.paused}
      class={props.paused ? undefined : "max-md:fixed max-md:inset-0 max-md:z-50 max-md:bg-background"}
      {...liveStatusLocaleAttrs(liveStatusLocale())}
      onSubmit={(event) => void handleSubmit(event)}
      novalidate
    >
      <ActionFooterShell
        class="md:h-auto"
        header={
          <div class="flex h-14 items-center justify-between border-b border-border-soft px-5 max-md:mt-[env(safe-area-inset-top)]">
            <IconButton
              aria-label={text("close")}
              class="size-10"
              type="button"
              variant="ghost"
              onClick={close}
            >
              <IconX class="size-5" />
            </IconButton>
            <h1
              tabindex={-1}
              ref={(title) => { heading = title; }}
              class="min-w-0 text-center text-base font-semibold leading-6 focus:outline-none"
            >
              {text("title")}
            </h1>
            <span aria-hidden="true" class="size-10 shrink-0" />
          </div>
        }
        bodyClass="px-5 py-5"
        footerClass="px-5"
        footer={
          <Show
            when={showReplaceConfirm()}
            fallback={
              <div class="flex md:justify-end">
                <Button
                  type="submit"
                  size="lg"
                  class="max-md:w-full md:min-w-[120px]"
                  disabled={locked() || media.busy()}
                >
                  {saving() ? text("saving") : text("save")}
                </Button>
              </div>
            }
          >
            <section
              data-return-replace-confirm
              aria-label={text("replaceSection")}
              class="flex flex-col gap-3"
            >
              <div class="space-y-1">
                <Type as="p" variant="body-strong">
                  {confirmCopy().title}
                </Type>
                <FormNote tone="warning">{confirmCopy().body}</FormNote>
              </div>
              <div class="flex flex-wrap items-center gap-3 md:justify-end">
                <Button
                  type="button"
                  disabled={locked() || media.busy()}
                  onClick={() => void handleConfirmSave()}
                >
                  {text("replaceAndSave")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving()}
                  onClick={() => setConfirmingReplace(false)}
                >
                  {text("keepEditing")}
                </Button>
              </div>
            </section>
          </Show>
        }
      >
        <div class="flex flex-col gap-6">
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

          <ProfileMediaField
            media={media}
            locked={locked()}
            available={props.owner.capabilities.publicMedia}
            removable={mutation() === "media-unavailable"}
            name={
              displayName().trim() || fallbackUserName(props.owner.profile.authorId)
            }
            avatarRef={props.owner.profile.avatarRef}
            coverRef={props.owner.profile.coverRef}
          />

          <div class="flex flex-col gap-2">
            <FormFieldLabel htmlFor="profile-display-name" label={text("name")} />
            <Input
              id="profile-display-name"
              name="displayName"
              type="text"
              dir="auto"
              value={displayName()}
              disabled={locked()}
              onInput={(event) => {
                setDisplayName(event.currentTarget.value);
                setValidationError("");
                setSavedNotice("");
                setConfirmingReplace(false);
              }}
            />
          </div>

          <div class="flex flex-col gap-2">
            <FormFieldLabel htmlFor="profile-bio" label={text("bio")} />
            <Textarea
              id="profile-bio"
              name="bio"
              dir="auto"
              value={bio()}
              disabled={locked()}
              onInput={(event) => {
                setBio(event.currentTarget.value);
                setValidationError("");
                setSavedNotice("");
                setConfirmingReplace(false);
              }}
            />
          </div>

          <Show when={validationError()}>
            <Type role="alert" class="text-destructive-text">
              {validationError()}
            </Type>
          </Show>

          <Show when={mutation() === "media-unavailable"}>
            <Type role="alert" class="text-destructive-text">
              {props.owner.capabilities.publicMedia
                ? text("pictureReplaceOrRemove")
                : text("pictureRemove")}
            </Type>
          </Show>

          <Show when={unknownOutcome()}>
            <div class="flex flex-col gap-3">
              <Type role="alert" class="text-destructive-text">
                {text("unknown")}
              </Type>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving()}
                  onClick={() => void handleRetryStatus()}
                >
                  {text("checkStatus")}
                </Button>
              </div>
            </div>
          </Show>

          <Show when={conflictOutcome()}>
            <div class="flex flex-col gap-3">
              <Type role="alert" class="text-destructive-text">
                {text("conflict")}
              </Type>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving()}
                  onClick={() => void handleReloadProfile()}
                >
                  {text("reload")}
                </Button>
              </div>
            </div>
          </Show>

          <Show when={savedNotice()}>
            <Type role="status" class="text-muted-foreground">
              {savedNotice()}
            </Type>
          </Show>
        </div>
      </ActionFooterShell>
      <Modal open={asking()} onOpenChange={setAsking}>
        <ModalContent
          aria-label={text("discardTitle")}
          dir={liveStatusLocaleAttrs(liveStatusLocale()).dir}
          hideCloseButton
          class="rounded-t-[var(--radius-sheet)] p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] sm:max-w-[440px] sm:rounded-[var(--radius-xl)]"
        >
          <div class="grid gap-5" lang={liveStatusLocale()}>
            <ModalHeader class="max-sm:pe-0 max-sm:text-center">
              <ModalTitle>{text("discardTitle")}</ModalTitle>
            </ModalHeader>
            {/* Keep comes first, so opening this never puts focus on Discard. */}
            <div class="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <Button
                class="max-sm:w-full"
                size="lg"
                type="button"
                variant="outline"
                onClick={() => setAsking(false)}
              >
                {text("keep")}
              </Button>
              <Button
                class="max-sm:w-full sm:min-w-[120px]"
                size="lg"
                type="button"
                variant="destructive"
                onClick={discard}
              >
                {text("discard")}
              </Button>
            </div>
          </div>
        </ModalContent>
      </Modal>
    </form>
  );
}
