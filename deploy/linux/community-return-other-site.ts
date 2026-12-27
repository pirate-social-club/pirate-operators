import assert from "node:assert/strict";
import { isIP } from "node:net";
import { spkiSha256OfCertificate } from "./hns-redirect-entrance.ts";
import dns from "node:dns/promises";
import { connect as openTls, checkServerIdentity } from "node:tls";

/** Whether a machine other than this one still answers as the community. It finds
 * a server that was forgotten, not one that is switched off or cut off and comes
 * back later. Nothing on this machine can prove that the old one is gone. */
export interface OtherSite {
  hostname: string;
  /** This server's public addresses. */
  own: string[];
  /** The lost server's, from the setup record in the copy. */
  old: string[];
  primaryPins?: readonly string[];
  port?: number;
  timeoutMs?: number;
  addresses?(hostname: string): Promise<string[]>;
}
async function publicAddresses(hostname: string) {
  const none = (error: NodeJS.ErrnoException) => {
    if (["ENODATA", "ENOTFOUND"].includes(error.code ?? "")) return [];
    return assert.fail("community_return_address_unread");
  };
  return (await Promise.all([dns.resolve4(hostname).catch(none), dns.resolve6(hostname).catch(none)])).flat();
}
/** Another customer can have the old address by now. Only a certificate for this
 * hostname makes an answer the community's, valid or expired. */
function answersAs(hostname: string, address: string, port: number, timeoutMs: number, pins?: readonly string[]) {
  return new Promise<boolean>((done) => {
    const socket = openTls({ host: address, port, servername: hostname, rejectUnauthorized: false });
    const end = (answer: boolean) => { clearTimeout(timer); socket.destroy(); done(answer); };
    const timer = setTimeout(() => end(false), timeoutMs);
    socket.once("error", () => end(false));
    socket.once("secureConnect", () => {
      const peer = pins ? socket.getPeerX509Certificate() : undefined;
      end(checkServerIdentity(hostname, socket.getPeerCertificate()) === undefined &&
        (!pins || !!peer && pins.includes(spkiSha256OfCertificate(peer))));
    });
  });
}
export async function otherSites(input: OtherSite) {
  if (input.primaryPins) {
    assert(input.old.length && input.old.every(address => isIP(address)) && input.primaryPins.length &&
      input.primaryPins.every(pin => /^[0-9a-f]{64}$/.test(pin)), "community_return_site_invalid");
  }
  const named = input.primaryPins ? [] : await (input.addresses ?? publicAddresses)(input.hostname);
  const asked = [...new Set([...named, ...input.old])].filter((address) => !input.own.includes(address));
  const answers = await Promise.all(asked.map((address) =>
    answersAs(input.hostname, address, input.port ?? 443, input.timeoutMs ?? 10_000, input.primaryPins)));
  return asked.filter((_, i) => answers[i]);
}
