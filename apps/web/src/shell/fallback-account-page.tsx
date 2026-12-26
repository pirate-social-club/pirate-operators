import { Show } from "solid-js";
import {
  Button,
  Card,
  CardContent,
  Type,
  buttonVariants,
} from "../design-system.ts";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { ProfileActivity } from "./reference/profile-activity.tsx";
import { ProfileLayout } from "./reference/profile-layout.tsx";
import { fragmentNavigationHref } from "./routing.ts";

/** AccountPage presentation from c7cb8783 shell/account-page.tsx. Centralized
 * persona/session/deletion services are replaced with the existing MOSS actions.
 * Profile identity/activity are supplied separately, never inferred from balance.
 */
function AccountSettings(props: CommunityPagesProps & { profile?: boolean }) {
  return (
    <main
      class="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 py-8"
      data-route-path={props.profile ? "/me" : "/settings"}
    >
      <Type as="h1" variant="h1">
        {props.profile ? "Profile" : "Settings"}
      </Type>
      <Card>
        <CardContent class="flex flex-col gap-4 p-5">
          <Show
            when={props.session}
            fallback={
              <>
                <Type>Sign in to manage your profile.</Type>
                <Show when={props.canSignIn}>
                  <Button
                    class="self-start"
                    disabled={props.busy || props.settling}
                    aria-busy={props.busy || props.settling ? "true" : undefined}
                    onClick={props.onSignIn}
                  >
                    Sign in
                  </Button>
                </Show>
              </>
            }
          >
            {(_account) => (
              <>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    onClick={() => props.onNavigate("/wallet")}
                  >
                    Wallet
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      props.onNavigate(
                        props.profile ? "/#/settings" : "/#/account",
                      )
                    }
                  >
                    {props.profile ? "Settings" : "View profile"}
                  </Button>
                </div>
                <Show when={props.onDownload}>
                  <Button
                    class="self-start"
                    variant="outline"
                    disabled={props.busy}
                    onClick={props.onDownload}
                  >
                    Download private history
                  </Button>
                </Show>
                {props.integrations?.accountSettings?.(props.context())}
                <Button
                  class="self-start"
                  variant="ghost"
                  onClick={props.onSignOut}
                  disabled={props.busy}
                >
                  Sign out
                </Button>
              </>
            )}
          </Show>
        </CardContent>
      </Card>
    </main>
  );
}

/** Fallback account/settings routes used when CommunityPages is mounted directly
 * without MountedCommunityProfiles. */
export function FallbackAccountPage(props: CommunityPagesProps) {
  const profile = () => {
    const value = props.integrations?.profile;
    return value &&
      value.communityId === props.communityId &&
      value.account.toLowerCase() === props.session?.mossAddress.toLowerCase()
      ? value
      : undefined;
  };
  return (
    <Show
      when={props.view === "account"}
      fallback={<AccountSettings {...props} />}
    >
      <Show
        when={props.session && profile() ? props.session : null}
        fallback={<AccountSettings {...props} profile />}
      >
        {(account) => (
          <ProfileLayout
            name={profile()!.name}
            handle={profile()?.handle}
            avatarRef={profile()?.avatarRef}
            coverRef={profile()?.coverRef}
            bio={profile()?.bio}
            servingOrigin={location.origin}
            settingsControl={
              <a
                class={buttonVariants({ variant: "outline" })}
                href={fragmentNavigationHref(
                  "/#/settings",
                  typeof location === "undefined"
                    ? undefined
                    : new URL(location.href),
                )}
              >
                Settings
              </a>
            }
          >
            <Show when={profile()?.activitySource}>
              {(dependencies) => (
                <ProfileActivity
                  profileId={account().mossAddress}
                  dependencies={dependencies()}
                />
              )}
            </Show>
            {profile()?.activity?.(props.context())}
          </ProfileLayout>
        )}
      </Show>
      <Show when={!props.settling && props.session?.mossAddress} keyed>
        {(_account) => (
          <>{props.integrations?.privateDance?.(props.context())}</>
        )}
      </Show>
    </Show>
  );
}
