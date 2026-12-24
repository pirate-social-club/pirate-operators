import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { KaraokeAuthRequiredState } from "../karaoke/route-states.tsx";
import { CommunityPageShell } from "./reference/community-page-shell.tsx";
const meta = { title: "Probe/Names", parameters: { layout: "fullscreen" } } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const KaraokeSignIn: Story = { render: () => <KaraokeAuthRequiredState title="Sign in to sing" description="" onExit={() => {}} onConnect={() => {}} /> };
export const CommunityMembers: Story = { render: () => <CommunityPageShell community={{ id: "harbor", handle: "harbor", name: "Harbor Collective", members: 1200, posts: [] }} /> };
export const CommunityPlain: Story = { render: () => <CommunityPageShell community={{ id: "harbor", handle: "harbor", name: "Harbor Collective", posts: [] }} /> };
