/** An error whose message we wrote for a person to read. A page shows the words of
 * these and of nothing else: whatever the browser or another library says was
 * not written for this page. */
export class ShownError extends Error {}

export function readableError(failure: unknown, fallback: string): string {
  return failure instanceof ShownError && failure.message.trim() ? failure.message : fallback;
}
