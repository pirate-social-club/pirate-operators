// Sample values matching Paper's "Proposed · Simple setup" sheet.
import type { DnsRecordView } from "./setup-pages.tsx";

export const domain = "songs.example.com";
export const records: DnsRecordView[] = [
  { type: "TXT", name: "_pirate-challenge.songs.example.com", value: "k7Qm2xVp9Lr4" },
  { type: "A", name: "songs.example.com", value: "203.0.113.7" },
];
export const registerRows = [
  { label: "Community", value: "Harbor Lights" },
  { label: "Home address", value: domain },
];
export const installRows = [...registerRows, { label: "Server", value: "This server" }];
export const publishRows = [{ label: "Publisher", value: "This server" }];
export const publishTerms = {
  window: [
    { label: "Starts", value: "2026-12-23 09:00:00 UTC" },
    { label: "Ends", value: "2027-01-22 09:00:00 UTC" },
  ],
  limits: [
    { label: "Songs", value: "50" },
    { label: "Storage", value: "5 GiB", detail: "5368709120 bytes" },
    { label: "Uploads", value: "250" },
    { label: "Song checks", value: "200" },
    { label: "Post fees", value: "0.01 ETH", detail: "10000000000000000 wei" },
  ],
};
export const activateTerms = {
  window: [
    { label: "Dance results decided by", value: "Your wallet" },
    { label: "Starts", value: "2026-12-23 09:00:00 UTC" },
    { label: "Ends", value: "2036-12-20 09:00:00 UTC" },
  ],
  limits: [],
};
