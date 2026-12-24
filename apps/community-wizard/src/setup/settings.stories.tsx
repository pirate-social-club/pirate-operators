import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { JSX } from "@solidjs/web";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import { EnsRow } from "./ens-pages.tsx";
import { HandshakeRow } from "./handshake-pages.tsx";
import { PostRoomRow } from "./post-room-row.tsx";
import { PostingWalletRow } from "./posting-wallet-row.tsx";
import { SettingsPage } from "./settings-page.tsx";
import { SpeechRow } from "./speech-pages.tsx";
import { StorageRow } from "./storage-row.tsx";
import { TelegramRow } from "./telegram-pages.tsx";

// Settings of a live community, in each state of its rows. All values are invented.
const meta = {
  title: "Wizard/Screens/Settings",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const act = () => {};
const GB = 1024 ** 3;
const bot = "@harborlightsbot";
const ens = "example-club-name.eth";
const content = `ipns://k51${"example".repeat(8)}`;
const settings = (rows: () => JSX.Element) => () => <SettingsPage onBack={act}>{rows()}</SettingsPage>;
const wallet = (balance: Web2PostingWalletView["balance"], feesTooHigh?: true) => () => (
  <PostingWalletRow
    wallet={{ address: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", network: "MegaETH testnet", balance, feesTooHigh }}
  />
);
const room = (left: number | undefined, low: boolean) => () => <PostRoomRow room={{ left, low, live: true }} />;

/** Every row at once. It is taller than a phone, so it scrolls. */
const everyRow = (error?: { message: string; code: string }) => () => (
  <>
    <StorageRow error={error} media={{ state: "saved", observation: { outcome: "ok", checkedAt: 0, pinCount: 128 } }} />
    <SpeechRow connected onReplace={act} />
    {wallet({ posts: 700, low: false, waitingSongs: 2 }, true)()}
    <TelegramRow pending onAdd={act} />
    <HandshakeRow name="club.example-name" onOpen={act} redirectRunning />
    <EnsRow name={ens} onOpen={act} />
    {room(24 * GB, false)()}
  </>
);
export const Settings: Story = { name: "settings", render: settings(everyRow()) };
/** The tallest: the storage check failed as well. */
export const StorageError: Story = {
  name: "settings-storage-error",
  render: settings(everyRow({ message: "Filebase check failed temporarily.", code: "media_storage_unavailable" })),
};
export const StorageRefused: Story = {
  name: "settings-storage-refused",
  render: settings(() => <StorageRow media={{ state: "saved", observation: { outcome: "declined", checkedAt: 0 } }} />),
};
export const SpeechConnected: Story = {
  name: "settings-speech",
  render: settings(() => <SpeechRow connected onReplace={act} />),
};
export const SpeechDeclined: Story = {
  name: "settings-speech-declined",
  render: settings(() => <SpeechRow onReplace={act} />),
};

export const Wallet: Story = { name: "settings-wallet", render: settings(wallet({ posts: 25_252, low: false })) };
export const WalletLow: Story = {
  name: "settings-wallet-low",
  render: settings(wallet({ posts: 12, low: true, waitingSongs: 0 })),
};
export const WalletWaiting: Story = {
  name: "settings-wallet-waiting",
  render: settings(wallet({ posts: 0, low: true, waitingSongs: 3 })),
};
export const WalletFees: Story = {
  name: "settings-wallet-fees",
  render: settings(wallet({ posts: 700, low: false, waitingSongs: 0 }, true)),
};
export const WalletFeesWaiting: Story = {
  name: "settings-wallet-fees-waiting",
  render: settings(wallet({ posts: 700, low: false, waitingSongs: 2 }, true)),
};
export const WalletUnread: Story = { name: "settings-wallet-unread", render: settings(wallet(undefined)) };

export const RoomLow: Story = { name: "settings-room-low", render: settings(room(3 * GB, true)) };
export const RoomFull: Story = { name: "settings-room-full", render: settings(room(0, true)) };
export const RoomUnread: Story = { name: "settings-room-unread", render: settings(room(undefined, true)) };

export const Telegram: Story = { name: "settings-telegram", render: settings(() => <TelegramRow />) };
export const TelegramPending: Story = {
  name: "settings-telegram-pending",
  render: settings(() => <TelegramRow pending onAdd={act} />),
};
export const TelegramReplacement: Story = {
  name: "settings-telegram-replacement",
  render: settings(() => <TelegramRow pending onAdd={act} onOpen={act} username={bot} />),
};
export const TelegramOff: Story = {
  name: "settings-telegram-off",
  render: settings(() => <TelegramRow deliveryOff onOpen={act} />),
};
export const TelegramConnected: Story = {
  name: "settings-telegram-connected",
  render: settings(() => <TelegramRow onOpen={act} username={bot} />),
};

export const HandshakeRunning: Story = {
  name: "settings-handshake-running",
  render: settings(() => <HandshakeRow name="club.example-name" onOpen={act} redirectRunning />),
};
export const HandshakeNotRunning: Story = {
  name: "settings-handshake-not-running",
  render: settings(() => <HandshakeRow name="club.example-name" onOpen={act} redirectRunning={false} />),
};
export const EnsNotPublished: Story = {
  name: "settings-ens",
  render: settings(() => <EnsRow name={ens} onOpen={act} />),
};
export const EnsConnected: Story = {
  name: "settings-ens-connected",
  render: settings(() => <EnsRow check="found" content={content} name={ens} onOpen={act} />),
};
export const EnsAttention: Story = {
  name: "settings-ens-attention",
  render: settings(() => <EnsRow attention content={content} name={ens} onOpen={act} />),
};
