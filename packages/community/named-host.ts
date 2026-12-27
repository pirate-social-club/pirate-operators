/** Canonical DNS labels. A numeric last label can make URL parsers treat the
 * entire name as an address, including hexadecimal and abbreviated forms. */
export function namedHost(host: string) {
  const last = host.slice(host.lastIndexOf(".") + 1);
  return host.length <= 253 && /[a-z]/.test(last) && !/^0x[0-9a-f]*$/.test(last) &&
    host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
}
