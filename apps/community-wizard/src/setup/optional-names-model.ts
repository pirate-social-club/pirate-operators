// Optional names beside the verified web address. This file holds page state
// only: it checks nothing, signs nothing and publishes nothing.
import { httpsOrigin } from "../../../../packages/community/manifest-core.ts";
import { normalizeHandshakeName } from "../../../../packages/community-setup/handshake-name.ts";
import type { EnsPublishOutageCode } from "../../server/web2-ens-mirror.ts";
import { normalizeEnsMirrorName } from "./ens-mirror-model.ts";

export type NameKind = "hns" | "ens";

/** How far one saved name has come. Only the server's facts move it on.
 * added: the owner entered a valid name. Nothing was checked.
 * checked: its records match. Not proof that the name works.
 * published: the .eth page was published (ENS only). The server checks the
 *   Content record only after this.
 * connected: people can open the community at the name. */
export type NameStage = "added" | "checked" | "connected" | "published";

export interface OptionalName {
  readonly name: string;
  readonly stage: NameStage;
}
export type OptionalNames = Partial<Record<NameKind, OptionalName>>;

/** The name as the server will save it, or null. */
export function validOptionalName(kind: NameKind, input: string): string | null {
  return kind === "hns" ? normalizeHandshakeName(input) : normalizeEnsMirrorName(input);
}

/** Every later stage describes an online community, so an offline one shows
 * only that the name was added. */
export function nameStatus(kind: NameKind, name: OptionalName, online: boolean): string {
  if (!online || name.stage === "added") return "Added";
  if (name.stage === "connected") return "Connected";
  if (name.stage === "published") return "Published";
  return kind === "hns" ? "Records found" : "Name checked";
}

/** Where the last publish stands. */
export type PublishState =
  | { readonly state: "publishing" }
  | { readonly state: "failed"; readonly code: EnsPublishOutageCode }
  /** It may have landed, so it is checked and never repeated. */
  | { readonly state: "unconfirmed" }
  | { readonly state: "checking" };

/** Another key holds this name. Publishing again cannot fix that, and could
 * tempt the owner to make a replacement key. */
export function canPublishAgain(code: EnsPublishOutageCode): boolean {
  return code !== "ens_mirror_ipns_key_custody_conflict";
}

/** The link to the community, or null for anything but a plain web address. */
export function communityUrl(domain: string): string | null {
  try {
    return httpsOrigin(`https://${domain}`);
  } catch {
    return null;
  }
}

// The three blocks of "Open the low ports for a Handshake name" in
// docs/BARE-SERVER-GUIDE.md. The server's owner runs them, never the Wizard.
export const LOW_PORTS_CHECK = `getent passwd | awk -F: '$3 >= 1000 && $3 < 65534 { print $1 }'
if command -v docker >/dev/null; then sudo docker ps --format '{{.Names}} {{.Networks}}'; fi
grep -rs ip_unprivileged_port_start /etc/sysctl.conf /etc/sysctl.d /run/sysctl.d /usr/lib/sysctl.d || echo no_existing_setting
cat /proc/sys/net/ipv4/ip_unprivileged_port_start
`;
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
export const LOW_PORTS_UNDO = `sudo rm /etc/sysctl.d/60-pirate-hns-ports.conf
sudo sysctl -w "net.ipv4.ip_unprivileged_port_start=$(cat "$HOME/port-floor-before")"
`;
