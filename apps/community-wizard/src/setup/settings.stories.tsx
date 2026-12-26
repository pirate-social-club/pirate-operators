import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import type { Web2MediaStorageView } from "../../server/web2-storage-setup.ts";
import { BackupCopyPage } from "./backup-copy-page.tsx";
import { PostRoomPage } from "./post-room-page.tsx";
import { PostingWalletPage } from "./posting-wallet-page.tsx";
import { SettingsGroup, SettingsPage, SettingsRow } from "./settings-page.tsx";
import {
  backupCopyValue,
  ensValue,
  handshakeValue,
  roomValue,
  speechValue,
  storageValue,
  telegramValue,
  walletValue,
} from "./settings-values.ts";
import { StorageStatusPage } from "./storage-status-page.tsx";

// Settings of a live community, and the pages that only it opens. All values are invented.
const meta = {
  title: "Wizard/Screens/Settings",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const act = () => {};
const GB = 1024 ** 3;
const content = `ipns://k51${"example".repeat(8)}`;
const saved = (outcome: string, pinCount?: number) =>
  ({ state: "saved", observation: { outcome, checkedAt: 0, pinCount } }) as Web2MediaStorageView;
const bot = (state: string, more: object = {}) =>
  ({ state, generation: 1, username: "@harborlightsbot", ...more }) as Parameters<typeof telegramValue>[0];
const wallet = (balance: Web2PostingWalletView["balance"], feesTooHigh?: true): Web2PostingWalletView => ({
  address: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
  network: "MegaETH testnet",
  balance,
  feesTooHigh,
});

interface State {
  running: boolean;
  ens: Parameters<typeof ensValue>[0];
  telegram: Parameters<typeof telegramValue>[0];
  speech: boolean;
  storage: Web2MediaStorageView;
  wallet: Web2PostingWalletView;
  room: Parameters<typeof roomValue>[0];
  backupCopy: Parameters<typeof backupCopyValue>[0];
}
const settled: State = {
  running: true,
  ens: { content, check: "found" },
  telegram: bot("connected"),
  speech: true,
  storage: saved("ok", 128),
  wallet: wallet({ posts: 120, low: false }),
  room: { left: 41 * GB, low: false, live: true },
  backupCopy: { at: Date.UTC(2026, 11, 25, 14, 30), overdue: false },
};
const settings = (part: Partial<State> = {}) => () => {
  const state = { ...settled, ...part };
  return (
    <SettingsPage onBack={act}>
      <SettingsGroup label="Addresses">
        <SettingsRow kind="Handshake" name="club.example-name" onOpen={act} value={handshakeValue({ redirectRunning: state.running })} />
        <SettingsRow kind="ENS" name="example-club-name.eth" onOpen={act} value={ensValue(state.ens)} />
      </SettingsGroup>
      <SettingsGroup label="Connections">
        <SettingsRow name="ElevenLabs" onOpen={act} value={speechValue("saved", state.speech)} />
        <SettingsRow name="Storage" onOpen={act} value={storageValue(state.storage)} />
        <SettingsRow name="Telegram" onOpen={act} value={telegramValue(state.telegram)} />
      </SettingsGroup>
      <SettingsGroup label="Server">
        <SettingsRow name="Posting wallet" onOpen={act} value={walletValue(state.wallet)} />
        <SettingsRow name="Room for new posts" onOpen={act} value={roomValue(state.room)} />
        <SettingsRow name="Backup copy" onOpen={act} value={backupCopyValue(state.backupCopy)} />
      </SettingsGroup>
    </SettingsPage>
  );
};

export const Settings: Story = { name: "settings", render: settings() };
/** Every row that can wait for the owner does. */
export const NeedsOwner: Story = {
  name: "settings-needs-owner",
  render: settings({
    running: false,
    ens: {},
    telegram: bot("disconnecting"),
    speech: false,
    storage: saved("declined"),
    wallet: wallet({ posts: 0, low: true, waitingSongs: 2 }),
    room: { left: 3 * GB, low: true, live: true },
    backupCopy: { at: Date.UTC(2026, 11, 22, 14, 30), overdue: true },
  }),
};
/** The server could not read these, or they are not connected. */
export const Unread: Story = {
  name: "settings-unread",
  render: settings({
    ens: { content, check: "elsewhere" },
    telegram: { state: "disconnected", generation: 0 } as State["telegram"],
    storage: saved("unavailable"),
    wallet: wallet(undefined),
    room: { left: undefined, low: true, live: true },
    backupCopy: { overdue: true, unreadable: true },
  }),
};
export const FeesAndFull: Story = {
  name: "settings-fees-and-full",
  render: settings({
    wallet: wallet({ posts: 700, low: false, waitingSongs: 2 }, true),
    room: { left: 0, low: true, live: true },
  }),
};

const settingsWithCoin = (coinText: "Not set up" | "Not finished" | "Live") => () => (
  <SettingsPage onBack={act}>
    <SettingsGroup label="Addresses">
      <SettingsRow kind="Handshake" name="club.example-name" onOpen={act} value={handshakeValue({ redirectRunning: true })} />
      <SettingsRow kind="ENS" name="example-club-name.eth" onOpen={act} value={ensValue(settled.ens)} />
    </SettingsGroup>
    <SettingsGroup label="Connections">
      <SettingsRow name="ElevenLabs" onOpen={act} value={speechValue("saved", true)} />
      <SettingsRow name="Storage" onOpen={act} value={storageValue(settled.storage)} />
      <SettingsRow name="Telegram" onOpen={act} value={telegramValue(settled.telegram)} />
    </SettingsGroup>
    <SettingsGroup label="Rewards">
      <SettingsRow name="Coin" onOpen={act} value={{ text: coinText }} />
    </SettingsGroup>
    <SettingsGroup label="Server">
      <SettingsRow name="Posting wallet" onOpen={act} value={walletValue(settled.wallet)} />
      <SettingsRow name="Room for new posts" onOpen={act} value={roomValue(settled.room)} />
    </SettingsGroup>
  </SettingsPage>
);

export const CoinNotSetUp: Story = {
  name: "Coin not set up",
  render: settingsWithCoin("Not set up"),
};
export const CoinNotFinished: Story = {
  name: "Coin not finished",
  render: settingsWithCoin("Not finished"),
};
export const CoinLive: Story = {
  name: "Coin live",
  render: settingsWithCoin("Live"),
};

const walletPage = (view: Web2PostingWalletView) => () => <PostingWalletPage onBack={act} wallet={view} />;
export const Wallet: Story = { name: "settings-wallet", render: walletPage(wallet({ posts: 25_252, low: false })) };
export const WalletLow: Story = {
  name: "settings-wallet-low",
  render: walletPage(wallet({ posts: 12, low: true, waitingSongs: 0 })),
};
export const WalletWaiting: Story = {
  name: "settings-wallet-waiting",
  render: walletPage(wallet({ posts: 0, low: true, waitingSongs: 2 })),
};
export const WalletFees: Story = {
  name: "settings-wallet-fees",
  render: walletPage(wallet({ posts: 700, low: false, waitingSongs: 2 }, true)),
};
export const WalletUnread: Story = { name: "settings-wallet-unread", render: walletPage(wallet(undefined)) };

const roomPage = (left: number | undefined, low: boolean) => () => <PostRoomPage onBack={act} room={{ left, low, live: true }} />;
export const Room: Story = { name: "settings-room", render: roomPage(41 * GB, false) };
export const RoomLow: Story = { name: "settings-room-low", render: roomPage(3 * GB, true) };
/** No song fits any more, but a small video does. */
export const RoomNoSong: Story = { name: "settings-room-no-song", render: roomPage(60 * 1024 ** 2, true) };
/** Not empty, but not even a small video fits. */
export const RoomNothingFits: Story = { name: "settings-room-nothing-fits", render: roomPage(32 * 1024 ** 2, true) };
export const RoomFull: Story = { name: "settings-room-full", render: roomPage(0, true) };
export const RoomUnread: Story = { name: "settings-room-unread", render: roomPage(undefined, true) };

const backupCopyPage = (copy: Parameters<typeof backupCopyValue>[0]) => () => <BackupCopyPage onBack={act} copy={copy} />;
export const BackupCopy: Story = {
  name: "settings-backup-copy",
  render: backupCopyPage({ at: Date.UTC(2026, 11, 25, 14, 30), overdue: false }),
};
export const BackupCopyOverdue: Story = {
  name: "settings-backup-copy-overdue",
  render: backupCopyPage({ at: Date.UTC(2026, 11, 22, 14, 30), overdue: true }),
};
export const BackupCopyCoinMissing: Story = {
  name: "settings-backup-copy-coin-missing",
  render: backupCopyPage({ at: Date.UTC(2026, 11, 25, 14, 30), overdue: true, coinMissing: true }),
};
export const BackupCopyNone: Story = {
  name: "settings-backup-copy-none",
  render: backupCopyPage({ overdue: false }),
};
export const BackupCopyNoneOverdue: Story = {
  name: "settings-backup-copy-none-overdue",
  render: backupCopyPage({ overdue: true }),
};
export const BackupCopyUnread: Story = {
  name: "settings-backup-copy-unread",
  render: backupCopyPage({ overdue: true, unreadable: true }),
};

export const Storage: Story = {
  name: "settings-storage",
  render: () => <StorageStatusPage media={saved("ok", 128)} onBack={act} />,
};
export const StorageRefused: Story = {
  name: "settings-storage-refused",
  render: () => <StorageStatusPage media={saved("declined")} onBack={act} />,
};
export const StorageRefusedError: Story = {
  name: "settings-storage-refused-error",
  render: () => (
    <StorageStatusPage
      error={{ message: "Filebase check failed temporarily.", code: "media_storage_unavailable" }}
      media={saved("declined")}
      onBack={act}
    />
  ),
};
export const StorageError: Story = {
  name: "settings-storage-error",
  render: () => (
    <StorageStatusPage
      error={{ message: "Filebase check failed temporarily.", code: "media_storage_unavailable" }}
      media={saved("ok", 128)}
      onBack={act}
    />
  ),
};
