/** A container that this installation does not own and that can write to its
 * storage. A stopped one counts too, because it can be started again. */
export interface StateWriterConflict {
  id: string;
  name: string;
  /** The container's own writable mounts that overlap the storage. */
  paths: string[];
}

export const STATE_WRITER_CODE = "unregistered_state_writer";

const SHOWN = 3,
  NAME_LIMIT = 48;

/** What the owner reads. It stays within the setup page's length limit, and
 * without usable names it still says what is wrong and what to do. */
export function stateWriterMessage(details?: unknown): string {
  const rows = (details as { containers?: unknown } | undefined)?.containers;
  const names = (Array.isArray(rows) ? rows : [])
    .map((row) => (row as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name))
    .map((name) => (name.length > NAME_LIMIT ? name.slice(0, NAME_LIMIT) + "…" : name));
  if (names.length < 2)
    return `Another container on this server uses this community’s storage${names.length ? ": " + names[0] : ""}. ` +
      "If you no longer need it, stop and remove it, then try again.";
  const shown = names.slice(0, SHOWN),
    rest = names.length - shown.length;
  const list = rest
    ? `${shown.join(", ")} and ${rest} more`
    : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
  return `Other containers on this server use this community’s storage: ${list}. ` +
    "If you no longer need them, stop and remove them, then try again.";
}
