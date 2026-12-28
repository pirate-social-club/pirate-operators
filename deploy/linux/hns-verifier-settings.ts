// Makes the private settings of the registrar's verifier for one site, from
// files the operator has placed in its private directory. site.json and
// leaf.pem are the site's public facts, known once setup has made its
// identities. The other files stay as they are when the site moves.
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { entranceTlsaOwner, validateEntranceLeafCertificate } from "../../packages/community-names/hns-entrance-records.ts";
import { privateDirectory, writePrivateFileOnce } from "./backend-state.ts";
import { readPrivateText } from "./installed-records.ts";

type Source = { nodeUrl: string; credential: string };

function row<T extends object>(text: string, keys: (keyof T & string)[]) {
  const value = JSON.parse(text) as T;
  assert(value && typeof value === "object" && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort()));
  return value;
}

/** `check` applies the service's own rules to the finished file. Only then does
 * it replace the current one. An error names a file and never quotes it. */
export async function writeHnsVerifierSettings(directory: string, check: (file: string) => Promise<unknown>) {
  const next = join(directory, "service.next.json"), file = join(directory, "service.json");
  let part = "directory";
  try {
    await privateDirectory(directory);
    await rm(next, { force: true });
    const read = (name: string) => readPrivateText(join(directory, part = name));
    const cert = await read("server.pem"), key = await read("server.key"), clientCa = await read("client-ca.pem");
    const { requestKey, answerKey } = row<{ requestKey: string; answerKey: string }>(
      await read("keys.json"), ["requestKey", "answerKey"]);
    const { port, primary, secondary } = row<{ port: number; primary: Source; secondary: Source }>(
      await read("machine.json"), ["port", "primary", "secondary"]);
    const { hnsRecords, authorities } = row<{ hnsRecords: string[]; authorities: { ns: string; host: string; port: number }[] }>(
      await read("site.json"), ["hnsRecords", "authorities"]);
    // The two lines setup printed as hnsRecords, unchanged.
    assert(Array.isArray(hnsRecords) && hnsRecords.length === 2);
    const [hostname = "", ipv4 = ""] = hnsRecords[0]!.split(". A ");
    const pin = `${entranceTlsaOwner(hostname)} TLSA 3 1 1 `;
    assert(isIP(ipv4) === 4 && hnsRecords[0] === `${hostname}. A ${ipv4}` && hnsRecords[1]!.startsWith(pin));

    const candidateLeafPem = new X509Certificate(await read("leaf.pem")).toString();
    const { spkiSha256 } = validateEntranceLeafCertificate({ cert: candidateLeafPem, expectedHostname: hostname });
    assert(hnsRecords[1] === pin + spkiSha256);

    part = "service.json";
    await writePrivateFileOnce(next, Buffer.from(JSON.stringify({ schema: "pirate.hns-verifier/1", cert, key,
      sites: [{ port, clientCa, requestKey, answerKey,
        site: { hostname, ipv4, spkiSha256, candidateLeafPem, authorities, primary, secondary } }] })));
    await check(next);
    await rename(file, join(directory, "service.previous.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rename(next, file);
    return { hostname, ipv4, spkiSha256, authorities, port };
  } catch {
    await rm(next, { force: true }).catch(() => {});
    throw new Error("hns_settings_refused " + part);
  }
}
