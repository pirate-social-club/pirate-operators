import { privateKeyToAccount } from "viem/accounts";

const raw = (name: string) => `${name}-key`.padEnd(32, ".");
const hex = (name: string) => `0x${Buffer.from(raw(name)).toString("hex")}` as const;
const ACCOUNTS = ["publisher", "operator", "live-feed"] as const;

/** Public test keys in the exact form of the ones that setup makes, all of them text. */
export const siteKeys: Record<string, string> = {
  ...Object.fromEntries(["channel", "media", "speech", "publisher"].map((name) => [`keys/roles/${name}.bin`, raw(name)])),
  ...Object.fromEntries(ACCOUNTS.map((name) => [`state/inputs/${name}.hex`, hex(name)])),
};
/** As `identities.json` names them. */
export const siteAddresses = Object.fromEntries(ACCOUNTS.map((name) => [name, privateKeyToAccount(hex(name)).address.toLowerCase()])) as
  Record<(typeof ACCOUNTS)[number], string>;
