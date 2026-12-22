/** A Handshake address in the form the Linux host accepts (choices.py):
 * two labels, such as listen.soundroom. The last one is never a number, so no
 * program can read an address. Shared by the Wizard page and its server. */
export function normalizeHandshakeName(input: string): string | null {
  const name = input.trim().toLowerCase().replace(/\.$/, "");
  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  if (!new RegExp(`^${label}\\.(?!0x[0-9a-f]*$)(?=[0-9-]*[a-z])${label}$`).test(name)) return null;
  if (name.endsWith(".localhost") || name.split(".").some((part) => part.slice(2, 4) === "--")) return null;
  return name;
}
