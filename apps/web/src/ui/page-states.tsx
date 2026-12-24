// Paper Patterns/States/PageStates: the standard states of a whole page, each
// built on ErrorState and its marks. A page shows one of them, never two.
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import {
  Button,
  buttonVariants,
  cn,
  IconArrowLeft,
  IconBell,
  IconButton,
  IconGearSix,
  IconPlaylist,
  IconUploadSimple,
  IconWallet,
  IconWarningCircle,
  IconX,
  Type,
} from "../design-system.ts";
import { IconPerson } from "../shell/reference/profile-avatar.tsx";
import { CommunityDocuments } from "./community-documents.tsx";
import { ErrorState } from "./error-state.tsx";

/** The community has not opened yet. It replaces the whole app and rechecks by itself. */
export function NotOpenYet(props: { slow: boolean; checking?: boolean; onCheck(): void }) {
  return (
    <main class="flex min-h-dvh w-full items-center bg-background text-foreground" data-not-open>
      <ErrorState
        page
        tone="waiting"
        headingLevel="h1"
        title="Almost ready"
        description={props.slow ? "This is taking longer than usual." : "This page will open by itself in a few minutes."}
        primaryAction={props.slow ? { label: "Check again", onClick: props.onCheck, disabled: props.checking } : undefined}
      />
    </main>
  );
}

/** Nothing of the page could be read. */
export function CouldNotLoad(props: {
  /** Completes "Couldn’t load …". */
  thing: string;
  /** The page's own title stands above. */
  underTitle?: boolean;
  offline?: boolean;
  /** One line that says what to do, when there is something else to do. */
  detail?: string;
  busy?: boolean;
  onRetry(): void;
  /** A member on their own settings can still sign out while nothing loads. */
  onSignOut?: () => void;
}) {
  return (
    <ErrorState
      page="whole"
      error
      headingLevel={props.underTitle ? "h2" : "h1"}
      tone="failed"
      title={props.offline ? "Can’t connect" : `Couldn’t load ${props.thing}`}
      description={props.offline ? "Check your connection." : props.detail}
      primaryAction={{ label: "Try again", onClick: props.onRetry, disabled: props.busy }}
      secondaryAction={props.onSignOut ? { label: "Sign out", onClick: props.onSignOut, disabled: props.busy } : undefined}
    />
  );
}

/** What is on screen stays; only reading it again failed. */
export function CouldNotRefresh(props: { busy?: boolean; onRetry(): void }) {
  return (
    <div
      class="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+5.25rem)] z-50 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-border-soft bg-card py-2 ps-4 pe-2 text-foreground md:bottom-6"
      data-refresh-notice
    >
      <IconWarningCircle aria-hidden="true" class="size-4 shrink-0 text-warning" />
      <Type as="p" role="status" variant="caption" class="min-w-0 flex-1">
        Couldn’t refresh
      </Type>
      <Button variant="ghost" size="sm" disabled={props.busy} onClick={() => props.onRetry()}>
        Try again
      </Button>
    </div>
  );
}

export type SignedOutPage =
  | "wallet"
  | "profile"
  | "settings"
  | "notifications"
  | "post"
  | "songs";

const SIGNED_OUT: Record<SignedOutPage, { title: string; icon: (props: { class?: string }) => JSX.Element }> = {
  wallet: { title: "Sign in to see your wallet", icon: IconWallet },
  profile: { title: "Sign in to see your profile", icon: IconPerson },
  settings: { title: "Sign in to change your settings", icon: IconGearSix },
  notifications: { title: "Sign in to see notifications", icon: IconBell },
  post: { title: "Sign in to post", icon: IconUploadSimple },
  songs: { title: "Sign in to see your songs", icon: IconPlaylist },
};

/**
 * Being signed out is not an error: a calm ring round the page's own icon, what
 * signing in gets you, and one button. Without a way to sign in there is no button.
 */
export function SignedOut(props: {
  page: SignedOutPage;
  /** The visitor was signed in a moment ago. */
  ended?: boolean;
  /** Sits above other content rather than filling the page. */
  compact?: boolean;
  busy?: boolean;
  onSignIn?: () => void;
  /** The learning documents, for the profile page's row of links. */
  learningPolicy?: { termsUrl: string; privacyUrl: string };
}) {
  const spec = () => SIGNED_OUT[props.page];
  const mark = () => {
    const Icon = spec().icon;
    return (
      <span
        aria-hidden="true"
        data-status-glyph="calm"
        class={cn(
          "inline-flex shrink-0 items-center justify-center rounded-full border-muted-foreground text-muted-foreground",
          props.compact ? "size-10 border-2" : "size-14 border-4",
        )}
      >
        <Icon class={props.compact ? "size-4" : "size-6"} />
      </span>
    );
  };
  return (
    <ErrorState
      page={props.compact ? false : "whole"}
      centered={props.compact}
      icon={mark()}
      title={props.ended ? "You were signed out" : spec().title}
      primaryAction={
        props.onSignIn ? { label: "Sign in", onClick: props.onSignIn, disabled: props.busy } : undefined
      }
    >
      {/* The signed-out account page keeps the community's documents in reach. */}
      <Show when={props.page === "profile"}>
        <CommunityDocuments learning={props.learningPolicy} />
      </Show>
    </ErrorState>
  );
}

/** A personal page's own heading above its state. */
export function PageFrame(props: {
  title: string;
  routePath: string;
  /** The phone header already shows the title. */
  titleInHeader?: boolean;
  /** A page that covers the phone's header closes from here. */
  onClose?: () => void;
  /** A page opened from another one leads back there. */
  backHref?: string;
  children: JSX.Element;
}) {
  return (
    <main
      data-route-path={props.routePath}
      class={cn(
        "mx-auto flex w-full max-w-[560px] flex-col gap-2 px-4 pt-2 pb-8 text-foreground md:pt-12",
        "[--state-below:calc(var(--shell-below,0rem)_+_2rem)] md:[--state-above:5.5rem]",
        props.backHref
          ? "max-md:[--state-above:calc(env(safe-area-inset-top)_+_3.5rem)]"
          : props.onClose
            ? "max-md:[--state-above:3.5rem]"
            : props.titleInHeader
              ? "max-md:[--state-above:calc(var(--shell-above,0rem)_+_1rem)]"
              : "max-md:[--state-above:calc(var(--shell-above,0rem)_+_3rem)]",
      )}
    >
      <div class={cn("flex items-center", props.backHref && "max-md:mt-[env(safe-area-inset-top)]", (props.onClose || props.backHref) && "max-md:grid max-md:grid-cols-[2.5rem_1fr_2.5rem]")}>
        <Show when={props.onClose}>
          <IconButton aria-label="Close" variant="ghost" class="md:hidden" onClick={() => props.onClose?.()}>
            <IconX class="size-6" />
          </IconButton>
        </Show>
        <Show when={props.backHref}>
          {(href) => (
            <a aria-label="Back" class={cn(buttonVariants({ variant: "ghost", size: "icon" }), "md:hidden")} href={href()}>
              <IconArrowLeft class="size-5 rtl:rotate-180" />
            </a>
          )}
        </Show>
        <Type
          as="h1"
          variant="h2"
          class={cn(
            "text-2xl leading-8 font-semibold tracking-tight",
            props.titleInHeader && "max-md:sr-only",
            props.onClose && "max-md:text-center max-md:text-base",
            props.backHref && "max-md:text-center max-md:text-xl max-md:leading-7",
          )}
        >
          {props.title}
        </Type>
      </div>
      {props.children}
    </main>
  );
}
