import { Show } from "solid-js";
import { LiveNotifications } from "../live/notifications.tsx";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { NotificationsContent } from "./notifications-content.tsx";
import { NotificationsPage } from "./notifications-page.tsx";

export function LiveNotificationsPage(props: CommunityPagesProps) {
  return (
    <NotificationsPage>
      {/* The session can be known before the community, which the rows' links name. */}
      <Show
        when={props.communityId && props.session?.csrf ? `${props.session.authorId}:${props.session.csrf}` : undefined}
        keyed
        fallback={
          props.session && (
            <NotificationsContent view={{ status: "loading" }} />
          )
        }
      >
        {(_identity) => {
          const authorId = props.session!.authorId;
          return (
            <LiveNotifications
              communityId={props.communityId}
              authorId={authorId}
              csrf={() => props.session?.csrf ?? ""}
              mediaAccount={props.integrations?.mediaAccount}
              refreshMediaAccount={props.integrations?.refreshMediaAccount}
              openDance={props.integrations?.danceNavigation?.open}
            />
          );
        }}
      </Show>
    </NotificationsPage>
  );
}
