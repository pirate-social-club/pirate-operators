/** Canonical DNS labels. A numeric last label can make URL parsers treat the
 * entire name as an address, including hexadecimal and abbreviated forms. */
export function namedHost(host: string) {
  const last = host.slice(host.lastIndexOf(".") + 1);
  return host.length <= 253 && /[a-z]/.test(last) && !/^0x[0-9a-f]*$/.test(last) &&
    host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
}

/** The one .eth page of this site that its current grant names, or undefined for
 * none and for several. The bot's song links and the page's Share both use it.
 * It throws on a grant that is malformed. */
export function ethPage(
  grant: { origin: string; communityId: string; generation: number; origins: readonly string[] } | undefined,
  site: { origin: string; communityId: string },
) {
  if (grant?.generation !== 2 || grant.origin !== site.origin || grant.communityId !== site.communityId) return;
  const pages = grant.origins.filter((page) => {
    const url = new URL(page);
    if (url.protocol !== "https:" || url.origin !== page) throw new Error("invalid_origin");
    return !url.port && /^.+\.eth\..+$/.test(url.hostname);
  });
  return pages.length === 1 && namedHost(new URL(pages[0]).hostname) ? pages[0] : undefined;
}
