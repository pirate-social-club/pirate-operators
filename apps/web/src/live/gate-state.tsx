// What the app draws for a page state other than the page itself.
import { Match, Switch } from "solid-js";
import { CouldNotLoad, PageFrame, SignedOut } from "../ui/page-states.tsx";
import { ListSkeleton } from "../ui/list-skeleton.tsx";
import type { PageGate, PersonalPage } from "./page-state.ts";

const HEADINGS: Record<PersonalPage, { title: string; path: string; inHeader?: boolean; back?: string }> = {
  wallet: { title: "Wallet", path: "/wallet" },
  profile: { title: "Profile", path: "/me", inHeader: true },
  settings: { title: "Settings", path: "/settings", back: "#/account" },
  notifications: { title: "Notifications", path: "/notifications" },
  post: { title: "Post a song", path: "/publish" },
};

export function GateState(props: {
  gate: PageGate;
  /** The failure was the connection itself. */
  offline?: boolean;
  detail?: string;
  busy?: boolean;
  /** The visitor was signed in a moment ago. */
  ended?: boolean;
  /** The phone header above already names the page. */
  titleInHeader?: boolean;
  onRetry(): void;
  /** Left out where signing in is not possible. */
  onSignIn?: () => void;
  /** Offered where a signed-in member's own page could not load. */
  onSignOut?: () => void;
  onClose?: () => void;
  learningPolicy?: { termsUrl: string; privacyUrl: string };
}) {
  const failed = () => (props.gate.kind === "failed" ? props.gate : undefined);
  const signedOut = () => (props.gate.kind === "signed-out" ? props.gate : undefined);
  return (
    <Switch>
      <Match when={props.gate.kind === "loading"}>
        <main class="mx-auto w-full max-w-[560px] px-4 pt-6 md:pt-12">
          <ListSkeleton label="Loading" rows={5} />
        </main>
      </Match>
      <Match when={failed()}>
        {(state) => (
          <main class="mx-auto w-full max-w-[560px] px-4">
            <CouldNotLoad
              thing={state().thing}
              offline={props.offline}
              detail={props.detail}
              busy={props.busy}
              onRetry={props.onRetry}
              onSignOut={props.onSignOut}
            />
          </main>
        )}
      </Match>
      <Match when={signedOut()}>
        {(state) => (
          <PageFrame
            title={HEADINGS[state().page].title}
            routePath={HEADINGS[state().page].path}
            titleInHeader={props.titleInHeader && HEADINGS[state().page].inHeader}
            backHref={HEADINGS[state().page].back}
            onClose={state().page === "post" ? props.onClose : undefined}
          >
            <SignedOut page={state().page} ended={props.ended} busy={props.busy} onSignIn={props.onSignIn}
              learningPolicy={props.learningPolicy} />
          </PageFrame>
        )}
      </Match>
    </Switch>
  );
}
