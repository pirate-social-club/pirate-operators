/** The Handshake name of the signed policy and the records that its owner
 * publishes. Public-zone verification runs only when the server has a
 * configured Handshake DNS resolver; without one no tick is ever claimed. */
import { entranceTlsaOwner } from "../../../packages/community-names/hns-entrance-records.ts";

export interface Web2HandshakeRecords {
  hostname: string;
  records: { type: "A" | "TLSA"; at: string; value: string }[];
}

export type Web2HandshakeRecordStatus =
  | "matched"
  | "unconfirmed"
  | "not-found"
  | "mismatch"
  | "remove";

export type Web2HandshakeCheckState =
  | "matched"
  | "unconfirmed"
  | "not-found"
  | "wrong";

export interface Web2HandshakeCheckedRecord {
  type: "A" | "TLSA" | "AAAA" | "CNAME";
  at: string;
  value: string;
  status: Web2HandshakeRecordStatus;
}

export type Web2HandshakeCheckResult =
  | {
      state: Web2HandshakeCheckState;
      checkedAt: number;
      records: Web2HandshakeCheckedRecord[];
    }
  | {
      state: "unavailable";
      checkedAt: number;
    };

export type Web2HandshakeOutcome =
  | {
      action: "handshake-check";
      state: Web2HandshakeCheckState;
      checkedAt: number;
      records: Web2HandshakeCheckedRecord[];
    }
  | {
      action: "handshake-check";
      state: "unavailable";
      checkedAt: number;
    };

export interface Web2HandshakeView extends Web2HandshakeRecords {
  /** This server reads its own redirect. Absent until the site runs. */
  redirectRunning?: boolean;
  /** True only when this server has a configured Handshake DNS resolver. */
  checkAvailable?: boolean;
  /** Last public-zone read from this session. Absent until Check runs. */
  check?: Web2HandshakeCheckResult;
}

export const handshakeRecords = (
  redirect: { hnsHostname: string; allowedSpkiSha256: readonly string[] },
  serverIpv4: string,
): Web2HandshakeRecords => ({
  hostname: redirect.hnsHostname,
  records: [
    { type: "A", at: redirect.hnsHostname, value: serverIpv4 },
    ...redirect.allowedSpkiSha256.map((digest) => ({
      type: "TLSA" as const,
      at: entranceTlsaOwner(redirect.hnsHostname).replace(/\.$/, ""),
      value: `3 1 1 ${digest}`,
    })),
  ],
});
