import { insist } from "./common.ts";
import { canonicalTld } from "./shared-identity.ts";

// Hosted Handshake names accept either a bare canonical TLD (<tld>) or a
// single-level child (<label>.<tld>) up to 63 characters total, never *.eth.
export function canonicalHostedHnsName(value: unknown): string {
  insist(
    typeof value === "string" && value.length <= 63,
    "invalid_hosted_hns_name",
  );
  const parts = value.split(".");
  insist(
    parts.length === 1 || parts.length === 2,
    "invalid_hosted_hns_name",
  );
  const canonical = parts.map((part) => canonicalTld(part));
  insist(
    canonical.length === 1 || canonical[1] !== "eth",
    "invalid_hosted_hns_name",
  );
  return canonical.join(".");
}

export function isDottedHostedHnsName(name: string): boolean {
  return canonicalHostedHnsName(name).includes(".");
}
