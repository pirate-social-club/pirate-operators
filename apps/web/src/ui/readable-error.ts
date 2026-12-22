// Only our own words reach the page. The browser's errors ("Failed to fetch",
// "Unexpected token") and bare server codes give way to the caller's sentence.
export function readableError(failure: unknown, fallback: string): string {
  if (!(failure instanceof Error) || !failure.message.trim()) return fallback;
  if (
    failure instanceof TypeError || failure instanceof SyntaxError || failure instanceof RangeError ||
    failure instanceof ReferenceError || (typeof DOMException !== "undefined" && failure instanceof DOMException)
  ) return fallback;
  return /^[a-z0-9]+(_[a-z0-9]+)+$/.test(failure.message.trim()) ? fallback : failure.message;
}
