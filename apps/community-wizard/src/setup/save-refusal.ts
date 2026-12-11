// What the runner said when it refused a key or token save, shared by the
// Wizard's key pages and their unit tests.
import { stoppedFailureFromError } from "./setup-failure.ts";

/** Why the runner refused or failed a save, in its words. */
export interface SaveRefusal {
  message: string;
  code?: string;
  /** Refused before any effect, so there is nothing to check. */
  settled: boolean;
}

/** The runner's answer to a thrown save, or undefined when no whole answer
 * arrived. Only a complete, coded refusal settles the save: a cut-off reply,
 * even a 200, may follow a save that landed. */
export function saveRefusal(error: unknown): SaveRefusal | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== "number" || status < 400) return undefined;
  const { message, code } = stoppedFailureFromError(error);
  return { message, ...(code ? { code } : {}), settled: status < 500 && code !== undefined };
}
