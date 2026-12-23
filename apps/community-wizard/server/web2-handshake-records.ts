/** The Handshake name of the signed policy and the two records that its owner
 * publishes. Nothing here reads DNS, so the page can show these values but can
 * never call the name verified. */
import { entranceTlsaOwner } from "../../../packages/community-names/hns-entrance-records.ts";

export interface Web2HandshakeRecords {
  hostname: string;
  records: { type: "A" | "TLSA"; at: string; value: string }[];
}
export interface Web2HandshakeView extends Web2HandshakeRecords {
  /** This server reads its own redirect. Absent until the site runs. */
  redirectRunning?: boolean;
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
