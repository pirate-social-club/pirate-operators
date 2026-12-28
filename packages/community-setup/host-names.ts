import { namedHost } from "../community/named-host.ts";

/** The names page of host setup: what it shows, and the two spellings that the
 * page's server, web2-host-setup/choices.py and web2-upgrade-host/names.py accept. */
export type HostNameKind = "hns" | "ens";

export interface HostNamesView {
  schema: "pirate.web2-host-names-view/1";
  state: "choose" | "saved" | "done";
  hostname: string;
  /** A name that choices.json already holds is not offered here. */
  offer: HostNameKind[];
  hns: string | null;
  ens: string | null;
  /** What the owner sets for the Handshake name. */
  records: { type: "A" | "TLSA"; at: string; value: string }[];
  /** Ports 80 and 443 are still closed to the site, so the name cannot work. */
  portsClosed: boolean;
  /** The site already runs, and an upgrade adds the names. */
  upgrade?: true;
  /** Only a fresh primary with an ENS name can open this separate review. */
  member?: {
    native: string;
    gateway: string;
    origins: string[];
    digest?: string;
    ipv4: string;
    version: string;
    communityId: string;
  };
}

const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

/** Two labels, such as club.example-name. The last one is never a number, so no
 * program can read an address. */
export function normalizeHandshakeName(input: string): string | null {
  const name = input.trim().toLowerCase().replace(/\.$/, "");
  if (name.split(".").length !== 2 || !namedHost(name)) return null;
  if (name.endsWith(".localhost") || name.split(".").some((part) => part.slice(2, 4) === "--")) return null;
  return name;
}

/** Setup accepts plain names only. The server also applies the full ENS rules. */
export function normalizePlainEnsName(input: string): string | null {
  const name = input.trim().toLowerCase();
  return name.length <= 63 && new RegExp(`^(?:${label}\\.)+eth$`).test(name) ? name : null;
}
