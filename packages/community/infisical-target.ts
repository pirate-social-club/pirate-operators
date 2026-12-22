// The Infisical site and environment that a launcher uses. Both are reviewed
// inputs. The login and every secret read go to this site, so nothing except a
// plain HTTPS origin is accepted.
import { insist } from "./common.ts";

export const DEFAULT_INFISICAL_URL = "https://app.infisical.com";
export const DEFAULT_INFISICAL_ENVIRONMENT = "staging";

/** Exactly one spelling per site: the HTTPS origin, with no credentials, path,
 * query, fragment, trailing slash, default port or upper case letters. */
export function infisicalUrl(value: unknown): string {
  insist(typeof value === "string" && value.length <= 2048 && URL.canParse(value), "infisical_url_invalid");
  const { protocol, origin } = new URL(value);
  insist(protocol === "https:" && origin === value, "infisical_url_invalid");
  return value;
}

/** An Infisical environment slug, such as `staging` or `production`. */
export function infisicalEnvironment(value: unknown): string {
  insist(typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?![\s\S])/.test(value),
    "infisical_environment_invalid");
  return value;
}

export interface InfisicalTarget { siteUrl: string; environment: string }

/** Only an omitted value selects the default. An empty or null one is refused. */
export function infisicalTarget(siteUrl?: unknown, environment?: unknown): InfisicalTarget {
  return {
    siteUrl: siteUrl === undefined ? DEFAULT_INFISICAL_URL : infisicalUrl(siteUrl),
    environment: environment === undefined ? DEFAULT_INFISICAL_ENVIRONMENT : infisicalEnvironment(environment),
  };
}
