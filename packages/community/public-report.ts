import { namedHost } from "./named-host.ts";

/** A publicly shareable location only. Never append viewer or post context.
 * Accept DNS names and simple, unescaped paths. Reject URL repairs, userinfo,
 * queries and fragments (including empty delimiters) before parsing. */
export function publicReport(value: unknown): { reportUrl?: string } {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._~-]*)*$/i.test(value) ||
    value.split("/").some((part) => part === "." || part === "..")
  ) return {};
  try {
    const url = new URL(value);
    if (
      !url.hostname.includes(".") || !namedHost(url.hostname) ||
      url.href.length > 2048
    ) return {};
    return { reportUrl: url.href };
  } catch {
    return {};
  }
}
