import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import { PostingWalletRow } from "./posting-wallet-row.tsx";
import { PostRoomRow } from "./post-room-row.tsx";
import { EnsRow } from "./ens-pages.tsx";
import { HandshakeRow } from "./handshake-pages.tsx";
import { StatusPage } from "./setup-states.tsx";
import { domain } from "./setup-story-fixtures.ts";
import { SpeechRow } from "./speech-pages.tsx";
import { StorageRow } from "./storage-row.tsx";
import { TelegramRow } from "./telegram-pages.tsx";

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
const room = (left: number | undefined, low: boolean) => () => (
  <StatusPage domain={domain} kind="live">
    <SpeechRow connected onReplace={() => {}} />
    <PostRoomRow room={{ left, low, live: true }} />
  </StatusPage>
);
export const RoomLow: Story = { name: "post-room-low", render: room(3 * 1024 ** 3, true) };
export const RoomFull: Story = { name: "post-room-full", render: room(0, true) };
export const RoomUnread: Story = { name: "post-room-unread", render: room(undefined, true) };
/** Every row at once: the layout check holds each action on a phone's first screen. */
const everyRow = (error?: { message: string; code: string }) => () => (
  <StatusPage domain={domain} kind="live">
    <StorageRow error={error} media={{ state: "saved", observation: { outcome: "ok", checkedAt: 0, pinCount: 128 } }} />
    <SpeechRow connected onReplace={() => {}} />
    <PostingWalletRow
      wallet={{
        address: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
        network: "MegaETH testnet",
        balance: { posts: 700, low: false, waitingSongs: 2 },
        feesTooHigh: true,
      }}
    />
    <PostRoomRow room={{ left: 24 * 1024 ** 3, low: false, live: true }} />
    <TelegramRow pending onAdd={() => {}} />
    <HandshakeRow name="club.example-name" onOpen={() => {}} redirectRunning />
    <EnsRow name="example-club-name.eth" onOpen={() => {}} />
  </StatusPage>
);
export const EveryRow: Story = { name: "posting-wallet-every-row", render: everyRow() };
/** The tallest finish page: the storage check failed as well. */
export const EveryRowStorageError: Story = {
  name: "posting-wallet-every-row-storage-error",
  render: everyRow({ message: "Filebase check failed temporarily.", code: "media_storage_unavailable" }),
};
