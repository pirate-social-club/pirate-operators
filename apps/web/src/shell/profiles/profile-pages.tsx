import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { isAccountRestricted } from "../../live/account-restricted.ts";
import { OwnerVideos } from "../../media/owner-videos.tsx";
import { BlockedAccounts } from "./blocked-accounts.tsx";
import {
  CommunityAccountSettings,
  CommunityProfilePage,
  type CommunityAccountProps,
  type ProfileSettingsServices,
} from "./pages.tsx";

export interface OwnerVideosConfig {
  readonly show: () => boolean;
  readonly authorityKey: () => string;
  readonly accountId: () => string;
  readonly csrf: () => string;
  readonly onWithdrawn: (id: string) => void;
}

export function ProfilePagesMount(
  props: CommunityAccountProps & {
    readonly view: string;
    readonly authorId?: string;
    readonly communityId: string;
    readonly authorityKey: string;
    readonly privateDance?: () => JSX.Element;
    readonly ownerVideos?: OwnerVideosConfig;
    readonly blockedAccountsKey?: string;
  },
) {
  const renderBlockedAccounts = () => (
    <BlockedAccounts authorityKey={props.blockedAccountsKey!} />
  );
  const renderRecordings = () => (
    <OwnerVideos
      authorityKey={props.ownerVideos!.authorityKey()}
      accountId={props.ownerVideos!.accountId()}
      csrf={props.ownerVideos!.csrf}
      onWithdrawn={props.ownerVideos!.onWithdrawn}
    />
  );

  const services: ProfileSettingsServices = {
    get privateHistory() {
      return props.services?.privateHistory;
    },
    get publicResults() {
      return props.services?.publicResults;
    },
    get telegram() {
      return props.services?.telegram;
    },
    get returnRelease() {
      return props.services?.returnRelease;
    },
    get blockedAccounts() {
      if (props.services?.blockedAccounts) return props.services.blockedAccounts;
      return props.blockedAccountsKey ? renderBlockedAccounts : undefined;
    },
    get recordings() {
      if (props.services?.recordings) return props.services.recordings;
      return props.ownerVideos?.show() ? renderRecordings : undefined;
    },
  };

  return (
    <Show
      when={props.view === "settings"}
      fallback={
        <>
          <CommunityProfilePage
            {...props}
            services={services}
            authorId={props.authorId}
          />
          <Show
            when={
              props.view === "account" &&
              props.integration.state().view.kind === "ready" &&
              props.session?.blocked !== true &&
              !isAccountRestricted()
            }
          >
            {props.privateDance?.()}
          </Show>
        </>
      }
    >
      <CommunityAccountSettings {...props} services={services} />
    </Show>
  );
}
