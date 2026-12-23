import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import { PostingWalletRow } from "./posting-wallet-row.tsx";
import { StatusPage } from "./setup-states.tsx";
import { domain } from "./setup-story-fixtures.ts";
import { SpeechRow } from "./speech-pages.tsx";

// The wallet that pays the network fees of posts, once the community is live.
const meta = {
  title: "Wizard/Screens/Posting wallet",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const live = (balance: Web2PostingWalletView["balance"], feesTooHigh?: true) => () => (
  <StatusPage domain={domain} kind="live">
    <SpeechRow connected onReplace={() => {}} />
    <PostingWalletRow
      wallet={{ address: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", network: "MegaETH testnet", balance, feesTooHigh }}
    />
  </StatusPage>
);

export const Enough: Story = { name: "posting-wallet", render: live({ posts: 25_252, low: false }) };
export const Low: Story = { name: "posting-wallet-low", render: live({ posts: 12, low: true, waitingSongs: 0 }) };
export const Waiting: Story = { name: "posting-wallet-waiting", render: live({ posts: 0, low: true, waitingSongs: 3 }) };
export const Fees: Story = { name: "posting-wallet-fees", render: live({ posts: 700, low: false, waitingSongs: 0 }, true) };
export const FeesWaiting: Story = { name: "posting-wallet-fees-waiting", render: live({ posts: 700, low: false, waitingSongs: 2 }, true) };
export const Unread: Story = { name: "posting-wallet-unread", render: live(undefined) };
