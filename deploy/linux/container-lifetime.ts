// A container keeps its id across an ordinary stop, start or restart and only
// its StartedAt advances. An applied receipt names the instances that loaded an
// activation, so the same containers at a later StartedAt are a later lifetime
// of what the receipt describes. A recreated container has another id.
export type ContainerInstance = { key: string; id: string; startedAt: string };

// The container runtime reports RFC 3339 with up to nine fractional digits and
// drops trailing zeros, so the text does not sort by time.
const stamp =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})(?![\s\S])/;

function instant(value: unknown): bigint | null {
  if (typeof value !== "string") return null;
  const match = stamp.exec(value);
  if (!match) return null;
  // Date.parse normalizes invalid calendar dates and 24:00 to the next day.
  const local = new Date(match[1] + "Z");
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== match[1])
    return null;
  const milliseconds = Date.parse(match[1] + match[3]);
  if (!Number.isSafeInteger(milliseconds)) return null;
  return (
    BigInt(milliseconds) * 1_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"))
  );
}

/**
 * How the recorded instances relate to the observed ones: "same" for the
 * identical lifetime, "earlier" when the same containers have since started
 * again, and null for anything else, including another container, a record
 * from after the observation, a mixed order or an unreadable time.
 */
export function recordedLifetime(
  recorded: unknown,
  observed: readonly ContainerInstance[],
): "same" | "earlier" | null {
  if (
    observed.length === 0 ||
    !Array.isArray(recorded) ||
    recorded.length !== observed.length
  )
    return null;
  let earlier = false;
  for (const [i, now] of observed.entries()) {
    const row: unknown = recorded[i];
    if (row === null || typeof row !== "object" || Array.isArray(row))
      return null;
    const then = row as Record<string, unknown>;
    if (then.key !== now.key || then.id !== now.id) return null;
    const before = instant(then.startedAt),
      after = instant(now.startedAt);
    if (before === null || after === null || before > after) return null;
    if (before < after) earlier = true;
  }
  return earlier ? "earlier" : "same";
}

/** Whether exactly this start of a container is over, from Docker's own row.
 * Another container, or a row that cannot be read, says nothing about it. */
export function containerStartEnded(started: ContainerInstance, actual: unknown): boolean {
  const { Id, State: state } = (actual ?? {}) as { Id?: unknown; State?: Record<string, unknown> };
  if (Id !== started.id || !state) return false;
  const lifetime = recordedLifetime([started], [{ ...started, startedAt: String(state.StartedAt) }]);
  return lifetime === "earlier" || (lifetime === "same" && state.Running === false && state.Paused === false &&
    state.Restarting === false && state.Pid === 0);
}
