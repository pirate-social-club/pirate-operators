import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { projectSongPosts } from "../decentralized-adapter.ts";
import { SongPlaybackProvider } from "../player/playback-context.tsx";
import { CommunityPostCard } from "../reference/community-post-card.tsx";
import { NameSite, NameSiteEmpty } from "./name-site.tsx";
import cover from "./pictures/cover.svg";

const meta = {
  title: "Community/Screens/A name as its own site (planned)",
  tags: ["screen"],
  parameters: {
    layout: "fullscreen",
    viewport: { options: { phone: { name: "Phone", styles: { width: "390px", height: "844px" } } } },
    docs: { description: { component:
      "Paper Names/Site. For after v1. The member's profile at their own Handshake name, without the app around it." } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
const community = { communityName: "Harbor Collective", communityHref: "https://club.harbor/" };
const hours = (count: number) => new Date(Date.now() - count * 3_600_000).toISOString();

function Site(props: { name: string; way?: "link" | "button" }) {
  const [song] = projectSongPosts({
    schema: "pirate.community-feed/1",
    communityId: "harbor-collective",
    posts: [{
      manifest: { schema: "pirate.community-post/4", postId: "harbor-lights", authorId: "nightowl", title: "Harbor Lights", language: "en", rating: "general" },
      audioUrl: "/storybook/silence.wav",
      postUrl: "https://club.harbor/#song-harbor-lights",
      transactionHash: "offline-fixture-receipt",
    }],
  }, { communityId: "harbor-collective", rows: [{ authorId: "nightowl", publicHandle: props.name, profileHref: "/" }] });
  if (!song) throw new Error("Missing song fixture");
  return (
    <NameSite {...community} name={props.name} bio="Late-night loops." coverSrc={cover} way={props.way}>
      <SongPlaybackProvider scopeKey="story:name-site">
        <CommunityPostCard post={{ ...song, publishedAt: hours(2) }} titleHref="https://club.harbor/#song-harbor-lights" nativeNavigation />
        <CommunityPostCard titleHref="https://club.harbor/#weekly-listening" nativeNavigation post={{
          id: "weekly-listening", kind: "text", authorHandle: props.name, title: "Weekly listening thread",
          body: "What have you had on repeat this week?", publishedAt: hours(5),
          readPlayback: async () => { throw new Error("Text posts have no audio."); },
        }} />
      </SongPlaybackProvider>
    </NameSite>
  );
}

export const Phone: Story = { name: "On a phone", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Site name="nightowl.harbor" /> };
export const Desktop: Story = { name: "On a computer", render: () => <Site name="nightowl.harbor" /> };
export const WithButton: Story = { name: "Other choice: a button to the community", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Site name="nightowl.harbor" way="button" /> };
export const Emoji: Story = { name: "An emoji name", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Site name="🌊.harbor" /> };
export const NoProfile: Story = { name: "A name without a profile", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <NameSiteEmpty {...community} name="nightowl.harbor" /> };
