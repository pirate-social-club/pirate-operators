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

export type HandshakeConnectRecordStatus =
  | "matched"
  | "unconfirmed"
  | "not-found"
  | "mismatch"
  | "remove";

export interface HandshakeConnectRecord {
  type: HandshakeConnectRecordKind;
  /** Full owner name when records live at different owners (A/TLSA). Omit for TLD apex records. */
  at?: string;
  value: string;
  /** Public-zone check result. Omit until a check has observed this record. */
  status?: HandshakeConnectRecordStatus;
}

const fqdnWithDot = (name: string) => {
  const trimmed = name.trim().replace(/\.+$/, "");
  return trimmed ? `${trimmed}.` : "";
};

export function formatHandshakeCopyAll(records: readonly HandshakeConnectRecord[]): string {
  return records
    .filter((record) => record.status !== "remove")
    .map((record) =>
      record.at
        ? `${fqdnWithDot(record.at)} ${record.type} ${record.value}`
        : `${record.type} ${record.value}`,
    )
    .join("\n");
}

/** Shorten long hex tokens (such as 64-hex TLSA or DS digests) for display only.
 * Copy and Copy all always emit the full record value. */
export function formatHandshakeDisplayValue(value: string): string {
  return value.replace(/\b[0-9a-f]{32,}\b/gi, (hex) => `${hex.slice(0, 8)}…${hex.slice(-8)}`);
}
