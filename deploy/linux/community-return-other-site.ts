import assert from "node:assert/strict";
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
function answersAs(hostname: string, address: string, port: number, timeoutMs: number) {
  return new Promise<boolean>((done, reject) => {
    const socket = openTls({ host: address, port, servername: hostname, rejectUnauthorized: false });
    const end = (answer?: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      if (answer === undefined) reject(Error("community_return_address_unread"));
      else done(answer);
    };
    // A closed port has no listener. Silence or a failed handshake is inconclusive.
    const timer = setTimeout(() => end(), timeoutMs);
    socket.once("error", (error: NodeJS.ErrnoException) => end(error.code === "ECONNREFUSED" ? false : undefined));
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      if (!peer?.subjectaltname && !peer?.subject?.CN) return end();
      end(checkServerIdentity(hostname, peer) === undefined);
    });
  });
}
export async function otherSites(input: OtherSite) {
  const named = await (input.addresses ?? publicAddresses)(input.hostname);
  const asked = [...new Set([...named, ...input.old])].filter((address) => !input.own.includes(address));
  const answers = await Promise.all(asked.map((address) =>
    answersAs(input.hostname, address, input.port ?? 443, input.timeoutMs ?? 10_000)));
  return asked.filter((_, i) => answers[i]);
}
