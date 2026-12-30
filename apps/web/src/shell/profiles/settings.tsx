import { createMemberPicture } from "../../live/member-picture.ts";
import { fallbackUserName } from "../fallback-name.ts";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import {
  Avatar,
  Button,
  cn,
  IconArrowLeft,
  IconButton,
  IconCaretRight,
  Type,
} from "../../design-system.ts";
import type { CommunityAccountProps } from "./pages.tsx";
import { CommunityProfileEditor } from "./editor.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { CouldNotLoad, SignedOut } from "../../ui/page-states.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted } from "../../live/account-restricted.ts";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs } from "../../live-status-locale.ts";
const publicHref = (id: string) => "/#profile-" + id;

const settingsRowClass =
  "flex min-h-14 w-full items-center justify-between gap-3 py-3 text-start text-base leading-6 text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50";

let editNext = false;
/** Edit on a profile: Settings then opens with the editor open, once. */
export const openEditorNext = () => {
  editNext = true;
};

/** Flat settings list matching Paper EHX-0 with only backed host actions. */
export function CommunityAccountSettings(
  props: CommunityAccountProps & {
    profile?: boolean;
  },
) {
  const [pending, setPending] = createSignal(false),
    [error, setError] = createSignal("");
  const [pendingAction, setPendingAction] = createSignal("");
  const [editing, setEditing] = createSignal<boolean | "paused">(editNext && !props.profile);
  // Edit on the own profile leads back there, the row in this list back here.
  let fromProfile = editNext && !props.profile;
  let editButton: HTMLButtonElement | undefined;
  editNext = false;
  let generation = 0,
    active = true;
  createEffect(
    () => props.integration.authorityKey(),
    (_key, before) => {
      generation++;
      setPending(false);
      setPendingAction("");
      setError("");
      // The first run is this page opening, perhaps from Edit.
      if (before !== undefined) setEditing(false);
    },
  );
  onCleanup(() => {
    active = false;
    generation++;
  });
  const restricted = () => props.session?.blocked === true || isAccountRestricted();
  const owner = () => {
    if (restricted()) return undefined;
    const view = props.integration.state().view;
    return view.kind === "ready" ? view.owner : undefined;
  };
  const editorOwner = () => {
    const current = editing() ? owner() : undefined;
    return current?.capabilities.metadata ? current : undefined;
  };
  const onEditorPage = () => editing() === true && !!editorOwner();
  let leaving = false;
  /** A stalled receipt or PUT still belongs to the mounted editor: "paused"
   * keeps it for the lifetime of this authorized owner view. */
  const leaveEditor = (state: false | "paused") => {
    leaving = true;
    setEditing(state);
    if (state === false && fromProfile) props.navigate("/#/account");
    fromProfile = false;
  };
  createEffect(
    () => editing(),
    (open) => {
      if (leaving && open !== true) editButton?.focus();
      leaving = false;
    },
  );
  const avatar = createMemberPicture(() => owner()?.profile.avatarRef ?? undefined);
  const run = async (
    operation: () => Promise<void>,
    failure: string,
    action = "",
  ) => {
    if (pending()) return;
    const current = generation;
    setPending(true);
    setPendingAction(action);
    setError("");
    try {
      await operation();
    } catch (error) {
      if (active && current === generation)
        setError(
          action === "private-history" &&
            (error as { code?: string })?.code === "study_history_expired"
            ? "This history has expired."
            : failure,
        );
    } finally {
      if (active && current === generation) {
        setPending(false);
        setPendingAction("");
      }
    }
  };
  return (
    <main
      class={cn(
        "mx-auto flex w-full max-w-[640px] flex-col pb-24 md:pb-12 md:pt-4",
        "[--state-below:calc(var(--shell-below,0rem)_+_8rem)]",
        props.profile
          ? "[--state-above:calc(var(--shell-above,0rem)_+_6rem)] md:[--state-above:7rem]"
          : "[--state-above:calc(env(safe-area-inset-top)_+_4.5rem)] md:[--state-above:5.5rem]",
      )}
      data-route-path={props.profile ? "/me" : "/settings"}
    >
      <Show
        when={!props.profile}
        fallback={
          <header class="px-5 pb-4 pt-6">
            <Type as="h1" variant="h1">
              Profile
            </Type>
          </header>
        }
      >
        <header
          hidden={onEditorPage()}
          class={onEditorPage() ? undefined : "flex h-14 items-center justify-between px-4 max-md:mt-[env(safe-area-inset-top)]"}
        >
          <IconButton
            aria-label="Back"
            variant="ghost"
            onClick={() => props.navigate("/#/account")}
          >
            <IconArrowLeft class="size-5 rtl:rotate-180" />
          </IconButton>
          <Type as="h1" variant="h3">Settings</Type>
          <span aria-hidden="true" class="size-10 shrink-0" />
        </header>
      </Show>

      <Show when={editorOwner()}>
        {(value) => (
          <CommunityProfileEditor
            integration={props.integration}
            owner={value()}
            paused={!onEditorPage()}
            onClose={() => leaveEditor(false)}
            onPause={() => leaveEditor("paused")}
            onResume={() => setEditing(true)}
            onSaved={props.onProfileSaved}
          />
        )}
      </Show>
      <div hidden={onEditorPage()} class={onEditorPage() ? undefined : "flex flex-col px-5"}>
        <Show
          when={owner()}
          fallback={
            <div class="flex flex-col gap-4 py-4">
              <Show when={!restricted() && props.integration.state().view.kind === "anonymous"}>
                {/* The app asks first; here the account stopped being signed in. */}
                <SignedOut
                  page="settings"
                  ended
                  busy={pending()}
                  onSignIn={
                    props.canSignIn
                      ? () => void run(props.signIn, "Couldn’t sign in. Try again.")
                      : undefined
                  }
                />
              </Show>
              <Show when={!restricted() && (props.integration.state().view.kind === "loading" || (props.integration.state().view.kind === "unavailable" && isCheckingAccountRestricted()))}>
                <ListSkeleton label="Checking your account" rows={4} />
              </Show>
              <Show when={restricted()}>
                <ErrorState
                  page="whole" tone="calm" headingLevel="h2"
                  title={accountRestrictedSentence()} {...wordsAttrs(accountRestrictedSentence())}
                  primaryAction={{ label: "Wallet", onClick: () => props.navigate("/wallet"), disabled: pending() }}
                  secondaryAction={props.canSignOut ? {
                    label: pending() && pendingAction() === "sign-out" ? "Signing out…" : "Sign out",
                    onClick: () => void run(props.logout, "That didn’t work. Try again.", "sign-out"), disabled: pending(),
                  } : undefined}
                />
              </Show>
              <Show when={!restricted() && props.integration.state().view.kind === "unavailable" && !isCheckingAccountRestricted()}>
                <CouldNotLoad
                  thing="your account"
                  underTitle
                  busy={pending()}
                  onRetry={() => void props.integration.controller()?.load()}
                  onSignOut={
                    props.canSignOut
                      ? () => void run(props.logout, "That didn’t work. Try again.", "sign-out")
                      : undefined
                  }
                />
              </Show>
              <div class="flex flex-wrap items-center gap-3">
                <Show when={props.canSignOut && !restricted() && props.integration.state().view.kind === "loading"}>
                  <Button
                    variant="ghost"
                    disabled={pending()}
                    onClick={() =>
                      void run(
                        props.logout,
                        "That didn’t work. Try again.",
                        "sign-out",
                      )
                    }
                  >
                    {pending() && pendingAction() === "sign-out"
                      ? "Signing out…"
                      : "Sign out"}
                  </Button>
                </Show>
              </div>
              <Show when={error()}>
                <Type role="alert" class="text-destructive-text">
                  {error()}
                </Type>
              </Show>
            </div>
          }
        >
          {(value) => (
            <div class="flex items-center gap-3 pb-4 pt-2">
              <Avatar
                fallback={value().profile.displayName ?? fallbackUserName(value().profile.authorId)}
                src={avatar()}
                fallbackSeed={value().profile.displayName ?? fallbackUserName(value().profile.authorId)}
              />
              <div class="min-w-0">
                <Type as="p" variant="body-strong" class="truncate">
                  {value().profile.displayName ?? fallbackUserName(value().profile.authorId)}
                </Type>
              </div>
            </div>
          )}
        </Show>

        <div
          data-settings-list
          class="flex flex-col divide-y divide-border-soft border-t border-border-soft"
        >
          <Show when={owner()}>
            {(value) => (
              <>
                <button
                  type="button"
                  class={settingsRowClass}
                  onClick={() =>
                    props.navigate(publicHref(value().profile.authorId))
                  }
                >
                  <span>View profile</span>
                  <IconCaretRight
                    aria-hidden="true"
                    class="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                  />
                </button>
                <Show when={value().capabilities.metadata}>
                  <button
                    type="button"
                    class={settingsRowClass}
                    ref={(button) => { editButton = button; }}
                    onClick={() => setEditing(true)}
                  >
                    <span>Edit profile</span>
                    <IconCaretRight
                      aria-hidden="true"
                      class="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                    />
                  </button>
                </Show>
                <button
                  type="button"
                  class={settingsRowClass}
                  onClick={() => props.navigate("/wallet")}
                >
                  <span>Wallet</span>
                  <IconCaretRight
                    aria-hidden="true"
                    class="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                  />
                </button>
                <Show when={props.services?.returnRelease}>
                  {props.services?.returnRelease?.()}
                </Show>
                <Show when={props.services?.blockedAccounts}>
                  {props.services?.blockedAccounts?.()}
                </Show>
                <Show when={props.services?.telegram}>
                  <div class="py-3">{props.services?.telegram?.()}</div>
                </Show>
                <Show when={props.services?.privateHistory}>
                  <button
                    type="button"
                    class={settingsRowClass}
                    disabled={pending()}
                    onClick={() =>
                      void run(
                        props.services!.privateHistory!,
                        "That didn’t work. Try again.",
                        "private-history",
                      )
                    }
                  >
                    <span>Download private history</span>
                  </button>
                </Show>
                <Show when={props.services?.publicResults}>
                  <div class="py-3">{props.services?.publicResults?.()}</div>
                </Show>
                <Show when={props.services?.recordings}>
                  <div class="py-3">{props.services?.recordings?.()}</div>
                </Show>
              </>
            )}
          </Show>

          <nav
            aria-label="Community documents"
            class="flex flex-col divide-y divide-border-soft"
          >
            <a
              class={settingsRowClass}
              href="/terms"
              target="_blank"
              rel="noopener"
            >
              Terms
            </a>
            <a
              class={settingsRowClass}
              href="/privacy"
              target="_blank"
              rel="noopener"
            >
              Privacy
            </a>
            <Show when={props.learningPolicy}>
              {(policy) => (
                <>
                  <a
                    class={settingsRowClass}
                    href={policy().termsUrl}
                    target="_blank"
                    rel="noopener"
                  >
                    Learning terms
                  </a>
                  <a
                    class={settingsRowClass}
                    href={policy().privacyUrl}
                    target="_blank"
                    rel="noopener"
                  >
                    Learning privacy
                  </a>
                </>
              )}
            </Show>
          </nav>

          <Show when={owner()}>
            <button
              type="button"
              class={settingsRowClass}
              disabled={pending()}
              onClick={() =>
                void run(
                  props.logout,
                  "That didn’t work. Try again.",
                  "sign-out",
                )
              }
            >
              <span>
                {pending() && pendingAction() === "sign-out"
                  ? "Signing out…"
                  : "Sign out"}
              </span>
            </button>
            <Show when={props.logoutAll}>
              {(logoutAll) => {
                const locale = liveStatusLocale();
                return (
                  <button
                    type="button"
                    class={settingsRowClass}
                    {...liveStatusLocaleAttrs(locale)}
                    disabled={pending()}
                    onClick={() =>
                      void run(
                        logoutAll(),
                        locale === "ar" ? "تعذر تسجيل الخروج. حاول مجدداً." : "That didn’t work. Try again.",
                        "sign-out-all",
                      )
                    }
                  >
                    <span>
                      {pending() && pendingAction() === "sign-out-all"
                        ? (locale === "ar" ? "جارٍ تسجيل الخروج…" : "Signing out…")
                        : (locale === "ar" ? "تسجيل الخروج من كل الأجهزة" : "Sign out everywhere")}
                    </span>
                  </button>
                );
              }}
            </Show>
          </Show>
        </div>

        <Show when={owner() && error()}>
          <Type role="alert" class="pt-3 text-destructive-text">
            {error()}
          </Type>
        </Show>
      </div>
    </main>
  );
}
