// Independently owned presentation from src/features/posts/shared-engagement/relative-time.ts @ c7cb87835a1858a1955c820b03d566365e6d42db
// The original adapter notes are in Git history at 5f686caf in docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
/**
 * The post card's compact age: "now", "5m", "2h", "3d". No separator and no
 * "ago"; the timestamp element carries the exact time for assistive tech.
 */
export function compactRelativeTime(
  value: string | undefined,
  now = Date.now(),
): string | undefined {
  if (!value) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (minutes === 0) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
