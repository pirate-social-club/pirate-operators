// The Management stories' data, as Paper draws it.
import type { CommunitySettings } from "./community-settings.ts";
import type { QueuedDance } from "./dance-queue.tsx";
import type { AccountTask, PastDrawing, RewardAccounts, RewardSong, RewardTask } from "./reward-tasks.ts";

const RULES = {
  rules:
    "Do the whole dance, in time with the song. Stay in frame from head to feet. Small slips are fine. Stopping or skipping a part is not.",
  ruleNote: "Judge 0:00 to 0:30. No count-in needed.",
};

// The review queue never says who danced.
export const DANCES: readonly QueuedDance[] = [
  { id: "dance-1", song: "Harbor Lights", detail: "Review by 21 December, 09:00", ...RULES },
  { id: "dance-2", song: "Midnight Waves", detail: "Review by 21 December, 12:00", ...RULES },
  { id: "dance-3", song: "Harbor Lights", detail: "Review by 21 December, 14:00", ...RULES },
];

export const ACCOUNTS: RewardAccounts = {
  ticketWallet: "0x5e7c2a91f04b8d3e6a15c9f2b7d048e3a1c691bd",
  payoutAccount: "0x12a7f3c9d04b8e6a15c2f7b09d3e8a4c6b1fc4f1",
  payoutGas: "test ETH",
  payoutToken: "Test USDm",
  payoutNetwork: "MegaETH testnet",
};

export const MONEY_TASKS: readonly AccountTask[] = [
  { id: "outside-payment", kind: "payment_check", amount: "$20", to: "0x9a27…3f2e" },
  { id: "prize-money", kind: "prize_money", balance: "$40" },
  { id: "gas", kind: "gas" },
];

const TICKET_WALLET = "Ticket wallet · 0x5e…91bd";
const PAYOUT_ACCOUNT = "Payout account · 0x12…c4f1";

export function tasks(oneAtATime?: boolean): readonly RewardTask[] {
  return [
    {
      id: "tickets-today",
      kind: "tickets",
      songs: 2,
      tickets: 3,
      amount: "$3",
      rows: [
        { label: "Midnight Waves", value: "1 ticket · $1" },
        { label: "Low Tide", value: "2 tickets · $2" },
        { label: "Total", value: "$3" },
        { label: "From", value: TICKET_WALLET },
        { label: "Fee", value: "About $0.02" },
      ],
    },
    {
      id: "prize-midnight",
      kind: "prize",
      song: "Midnight Waves",
      amount: "$120",
      rows: [
        { label: "Song", value: "Midnight Waves" },
        { label: "Prize", value: "$120" },
        { label: "Winners", value: "6" },
        { label: "To", value: TICKET_WALLET },
        { label: "Fee", value: "About $0.02" },
      ],
    },
    {
      id: "winners-due",
      kind: "winners",
      amount: "$60",
      oneAtATime,
      winners: [
        { id: "nightowl", name: "nightowl.pirate", amount: "$30", status: "ready" },
        { id: "wavemaker", name: "wavemaker.pirate", amount: "$30", status: "ready" },
        { id: "tidewatcher", name: "tidewatcher.pirate", amount: "$30", status: "unclaimed" },
        { id: "loop", name: "loop.pirate", amount: "$30", status: "unclaimed" },
        { id: "reef", name: "reef.pirate", amount: "$20", status: "paid" },
        { id: "kelp", name: "kelp.pirate", amount: "$20", status: "expired" },
      ],
      rows: [
        { label: "People", value: "2" },
        { label: "Amount", value: "$60" },
        { label: "From", value: PAYOUT_ACCOUNT },
      ],
    },
  ];
}

export const SONGS: readonly RewardSong[] = [
  {
    id: "harbor-lights",
    title: "Harbor Lights",
    summary: "4 entered · 2 tickets",
    left: "$8 left",
    facts: [
      { label: "Left", value: "$8" },
      { label: "Ends", value: "31 January" },
      { label: "Tickets today", value: "2" },
      { label: "Entered today", value: "4" },
      { label: "Won", value: "$0" },
    ],
  },
  {
    id: "midnight-waves",
    title: "Midnight Waves",
    summary: "2 entered · No ticket today",
    left: "$3 left",
    facts: [{ label: "Left", value: "$3" }],
  },
  {
    id: "low-tide",
    title: "Low Tide",
    summary: "6 entered · No ticket today",
    left: "$12 left",
    facts: [{ label: "Left", value: "$12" }],
  },
];

export const PAST: readonly PastDrawing[] = [
  {
    date: "Yesterday",
    results: [
      { song: "Midnight Waves", outcome: "6 winners" },
      { song: "Harbor Lights", outcome: "No win" },
    ],
  },
  { date: "20 December", results: [{ song: "Low Tide", outcome: "4 winners" }] },
];

export const SETTINGS: CommunitySettings = {
  profile: { name: "Harbor Collective", description: "Sea songs, sung badly and together." },
  links: [
    { id: "songbook", name: "Songbook", url: "https://harbor.example/songbook" },
    { id: "instagram", name: "Instagram", url: "https://instagram.com/harborsongs" },
  ],
  address: { main: "harbor.club" },
  connections: { elevenlabs: true, storage: true, telegram: "@harborbot" },
  hiddenPosts: [{ id: "thread", title: "Weekly listening thread", detail: "Hidden 20 December" }],
};
