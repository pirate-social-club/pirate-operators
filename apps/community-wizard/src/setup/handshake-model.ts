// Pure Handshake records types and formatting shared by the UI and Node tests.
// No SolidJS or DOM imports.

export type HandshakeConnectRecordKind =
  | "TXT"
  | "GLUE4"
  | "NS"
  | "DS"
  | "A"
  | "TLSA"
  | "AAAA"
  | "CNAME";

export type HandshakeConnectRecordStatus = "matched" | "mismatch" | "remove";

export interface HandshakeConnectRecord {
  type: HandshakeConnectRecordKind;
  /** Full owner name when records live at different owners (A/TLSA). Omit for TLD apex records. */
  at?: string;
  value: string;
  /** Public-zone check result. Omit until a check has observed this record. */
  status?: HandshakeConnectRecordStatus;
}

export function formatHandshakeCopyAll(records: readonly HandshakeConnectRecord[]): string {
  return records
    .filter((record) => record.status !== "remove")
    .map((record) => (record.at ? `${record.at} ${record.type} ${record.value}` : `${record.type} ${record.value}`))
    .join("\n");
}
