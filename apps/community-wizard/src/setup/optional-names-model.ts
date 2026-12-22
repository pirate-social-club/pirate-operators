// Optional names beside the verified web address. This file holds page state
// only: it checks nothing, signs nothing and publishes nothing.

export type NameKind = "hns" | "ens";

/** How far one optional name has come.
 * draft: a name is entered, its records are not confirmed.
 * checked: the records matched during setup. Not proof that the name works.
 * connected: the online community answered at the name (Handshake only).
 * published: the .eth page was published (ENS only). */
export type NameStage = "draft" | "checked" | "connected" | "published";

export interface OptionalName {
  readonly name: string;
  readonly stage: NameStage;
}
export type OptionalNames = Partial<Record<NameKind, OptionalName>>;

/** Words for a finished stage. "Connected" and "Published" describe an online
 * community, so an offline one never shows them. */
export function nameStatus(kind: NameKind, name: OptionalName, online: boolean): string | undefined {
  if (name.stage === "draft") return undefined;
  if (online && kind === "hns" && name.stage === "connected") return "Connected";
  if (online && kind === "ens" && name.stage === "published") return "Published";
  return kind === "hns" ? "Records found" : online ? "Name checked" : "Checked";
}

/** Run by the server's owner, never by the Wizard. */
export const LOW_PORTS_COMMAND = `FLOOR_FILE=/etc/sysctl.d/60-pirate-hns-ports.conf
FLOOR="$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start)"
if [ "$FLOOR" -gt 80 ]; then
  printf '%s\\n' "$FLOOR" > "$HOME/port-floor-before"
  printf 'net.ipv4.ip_unprivileged_port_start = 80\\n' | sudo tee "$FLOOR_FILE"
  sudo sysctl -p "$FLOOR_FILE"
else
  echo floor_already_low_enough
fi
cat /proc/sys/net/ipv4/ip_unprivileged_port_start
`;

/** The web address whose optional names this tab skipped. Kept apart from the
 * drafts, so a skip never erases a name and a name never undoes a skip. */
const SKIPPED_KEY = "pirate.optional-names-skipped";
const DRAFTS_KEY = "pirate.optional-names-drafts";

export function retainSkippedNames(domain: string) {
  sessionStorage.setItem(SKIPPED_KEY, domain);
}
export function skippedNames(domain: string): boolean {
  return sessionStorage.getItem(SKIPPED_KEY) === domain;
}

/** Only the entered names. A check result is not kept: after a reload the
 * records are checked again. */
export function retainNameDrafts(domain: string, names: OptionalNames) {
  sessionStorage.setItem(DRAFTS_KEY, JSON.stringify({ domain, hns: names.hns?.name, ens: names.ens?.name }));
}
export function savedNameDrafts(domain: string): OptionalNames {
  try {
    const saved = JSON.parse(sessionStorage.getItem(DRAFTS_KEY) ?? "null");
    if (saved?.domain !== domain) return {};
    const draft = (name: unknown): OptionalName | undefined =>
      typeof name === "string" && name ? { name, stage: "draft" } : undefined;
    return { hns: draft(saved.hns), ens: draft(saved.ens) };
  } catch {
    return {};
  }
}
