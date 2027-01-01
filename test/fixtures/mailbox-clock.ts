import { readFile } from "node:fs/promises";
import type { Plugin } from "esbuild";

// Only the Durable Object moves. Its clock also governs consumption and leases.
export function mailboxClock(mailboxLeadMs: number): Plugin[] {
  return mailboxLeadMs ? [{ name: "mailbox-clock", setup(build) {
    build.onLoad({ filter: /\/recognition-mailbox\.ts$/ }, async ({ path }) => ({
      loader: "ts",
      contents: `const Date = { now: () => globalThis.Date.now() + ${mailboxLeadMs} };\n` + await readFile(path, "utf8"),
    }));
  } }] : [];
}
