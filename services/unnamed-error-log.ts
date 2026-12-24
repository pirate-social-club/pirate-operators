// The one log line for an error that the application answers without a name.
// The caller only reads "community_service_unavailable", so this line is all
// that is left of the cause. An error's own words can quote a request: a parser
// quotes the body, a chain client the address and its server. Those are masked.

const MASK = "[…]";
/** Words of a route. An id or a token has digits or capitals. */
const ROUTE_WORD = /^[a-z][a-z-]{0,31}$/;

function route(request: Request) {
  const words = new URL(request.url).pathname.split("/").slice(1);
  if (words[0] !== "api") return `${request.method} page`;
  return `${request.method} /${words.map((word) => (ROUTE_WORD.test(word) ? word : MASK)).join("/")}`;
}

/** The first line, with the next where it only announces that: "…falsy value:". */
function firstWords(text: string) {
  const [first = "", ...rest] = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return first.endsWith(":") && rest[0] ? `${first} ${rest[0]}` : first;
}

function words(value: unknown) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, 4000).trim(),
    line = firstWords(text),
    from = line.indexOf('"'),
    to = line.lastIndexOf('"');
  // A quoted body has quotation marks of its own, and may go on below this line.
  const ended = to > from && !text.includes("\n");
  return (from < 0 ? line : line.slice(0, from) + MASK + (ended ? line.slice(to + 1) : ""))
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, MASK)
    .replace(/\S+@\S+/g, MASK)
    // Host names and numeric addresses, but not "statement.bind is not a function".
    .replace(/(?:[\w-]+\.)+[\w-]+(?::\d+)?\b(?! is not )/g, MASK)
    .replace(/(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}/gi, MASK)
    .replace(/0x[0-9a-f]{8,}|\d{6,}/gi, MASK)
    .replace(/(?=[\w+/=-]*\d)[\w+/=-]{16,}/g, MASK)
    .slice(0, 200);
}

function described(error: unknown) {
  const { name, code, message } = Object(error) as Record<string, unknown>;
  return {
    error: typeof name === "string" && /^[A-Za-z_]{1,60}$/.test(name) ? name : "unknown",
    ...(typeof code === "string" && /^[A-Z][A-Z0-9_]{1,59}$/.test(code) ? { code } : {}),
    message: words(message),
  };
}

export function logUnnamedError(request: Request, error: unknown) {
  // "fetch failed" says nothing without its cause.
  const cause = error instanceof Error ? error.cause : undefined;
  console.error(
    JSON.stringify({
      level: "error",
      event: "unnamed_error",
      route: route(request),
      ...described(error),
      ...(cause === undefined ? {} : { cause: described(cause) }),
    }),
  );
}
