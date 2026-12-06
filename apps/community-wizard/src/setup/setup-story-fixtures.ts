// Sample values matching Paper's "Proposed · Simple setup" sheet.
import type { DnsRecordView } from "./setup-pages.tsx";

export const domain = "songs.example.com";
export const apex = "example.com";
export const records: DnsRecordView[] = [
  { type: "TXT", name: "_pirate-challenge.songs", value: "k7Qm2xVp9Lr4" },
  { type: "A", name: "songs", value: "203.0.113.7" },
];
export const registerRows = [
  { label: "Community", value: "Harbor Lights" },
  { label: "Address", value: domain },
];
export const installRows = [...registerRows, { label: "Server", value: "This server" }];
export const publishRows = [{ label: "Publisher", value: "This server" }];
