// Planned. nightowl.harbor as its own site, after Paper Names/Site (a2RA8): the
// member's profile without the app around it. It only shows; a post opens in the
// community.
import type { JSX } from "@solidjs/web";
import { buttonVariants, cn } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { ProfileLayout } from "../reference/profile-layout.tsx";

export function NameSite(props: {
  name: string;
  communityName: string;
  communityHref: string;
  bio?: string;
  coverRef?: string;
  avatarRef?: string;
  children?: JSX.Element;
}) {
  return (
    <main class="min-h-dvh bg-background text-foreground">
      <ProfileLayout
        name={props.name}
        handle={props.name}
        communityName={props.communityName}
        bio={props.bio}
        coverRef={props.coverRef}
        avatarRef={props.avatarRef}
        controlBesideName
        settingsControl={
          <a href={props.communityHref} class={cn(buttonVariants({}), "inline-flex w-full items-center justify-center")}>
            Open {props.communityName}
          </a>
        }
      >
        {props.children}
      </ProfileLayout>
    </main>
  );
}

/** A name nobody claimed in the app, or whose profile is hidden. */
export function NameSiteEmpty(props: { name: string; communityName: string; communityHref: string }) {
  return (
    <main class="mx-auto flex min-h-dvh w-full max-w-[640px] flex-col bg-background px-5 text-foreground">
      <div class="flex flex-1 items-center justify-center">
        <ErrorState page tone="calm" headingLevel="h1" title={props.name} description="There’s no profile here." />
      </div>
      <div class="border-t border-border-soft pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
        <a href={props.communityHref} class={cn(buttonVariants({ size: "lg" }), "inline-flex w-full items-center justify-center")}>
          Open {props.communityName}
        </a>
      </div>
    </main>
  );
}
