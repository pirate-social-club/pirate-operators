/** Values that are created on a new host and never leave it. Nothing here
 * replaces an existing file, and no return value or error contains a secret. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bytes32 } from "../../packages/community/common.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { entranceTlsaOwner } from "../../packages/community-names/hns-entrance-records.ts";
import { hash, privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import { spkiSha256OfCertificate, type HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { requireRedirectName, verifyRedirectLeaf } from "./shared-ingress.ts";

const run = promisify(execFile);
const RECORD = "identities.json";
const DRAWING = "drawing.hex";
const ACCOUNTS = ["publisher", "operator", "live-feed"] as const;

/** Public facts only. The community key is public: it goes in the signed policy. */
export interface HostIdentities {
  schema: "pirate.web2-host-identities/1";
  hostname: string;
  communityKey: Hex;
  communityId: Hex;
  durableScope: string;
  rewardsProgramId: Hex;
  addresses: Record<(typeof ACCOUNTS)[number], string>;
  swarmTokenSha256: string;
  upstreamCaSha256: string;
}

async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function put(path: string, bytes: string | Uint8Array) {
  const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function secret(path: string, size: number) {
  const file = await privateFile(path, size);
  try {
    const bytes = await file.readFile();
    assert(bytes.length === size, "host_setup_key_file_invalid");
    return bytes;
  } finally {
    await file.close();
  }
}

/** The address of a key in exactly the form that the runtime embeds: 0x, 64 lowercase hex, no newline. */
export function accountAddress(bytes: Buffer) {
  const text = bytes.toString("latin1");
  assert(/^0x[0-9a-f]{64}$/.test(text) && text.length === 66, "host_setup_key_file_invalid");
  return privateKeyToAccount(text as Hex).address.toLowerCase();
}

async function keyAddress(path: string) {
  const bytes = await secret(path, 66);
  try {
    return accountAddress(bytes);
  } finally {
    bytes.fill(0);
  }
}

export function certificateFits(key: Buffer | undefined, certificate: Buffer | undefined) {
  try { return new X509Certificate(certificate!).checkPrivateKey(createPrivateKey(key!)); } catch { return false; }
}
/** The application's certificate, by the private authority that made it. */
export function requireServerCertificate(certificate: Buffer, authority: Buffer, hostname: string) {
  const leaf = new X509Certificate(certificate);
  assert(leaf.checkHost(hostname) !== undefined && leaf.verify(new X509Certificate(authority).publicKey),
    "host_setup_identities_changed");
}
/** The record of a finished set, for this hostname. Its ID follows from its key. */
export function requireHostIdentities(saved: HostIdentities, hostname: string) {
  assert(saved.schema === "pirate.web2-host-identities/1" && saved.hostname === hostname, "host_setup_hostname_changed");
  assert(saved.communityId === directoryInstanceId(6343, bytes32(saved.communityKey)) && /^[0-9a-f]{64}$/.test(saved.durableScope),
    "host_setup_identities_changed");
  bytes32(saved.rewardsProgramId);
}

/** Private connection between Caddy and the application on this host. The CA
 * key exists only in memory and is removed before this returns. */
async function certificate(inputs: string, hostname: string) {
  const work = await mkdtemp("/dev/shm/web2-host-");
  const openssl = (...args: string[]) =>
    run("/usr/bin/openssl", args, { cwd: work, env: { PATH: "/usr/bin:/bin" }, timeout: 60_000 });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-sha256"];
  try {
    await openssl("req", "-new", "-x509", ...key, "-days", "3760", "-keyout", "ca.key", "-out", "upstream-ca.crt",
      "-subj", "/CN=private-upstream", "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext", "keyUsage=critical,keyCertSign,cRLSign");
    // The hostname can be longer than a common name allows, so only the SAN has it.
    await openssl("req", "-new", ...key, "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=private-application");
    await writeFile(join(work, "ext"), ["basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth", `subjectAltName=DNS:${hostname},IP:127.0.0.1`, ""].join("\n"));
    await openssl("x509", "-req", "-days", "3700", "-sha256", "-CA", "upstream-ca.crt", "-CAkey", "ca.key",
      "-set_serial", "0x" + randomBytes(16).toString("hex"), "-extfile", "ext", "-in", "server.csr", "-out", "server.crt");
    await openssl("verify", "-no-CApath", "-no-CAstore", "-CAfile", "upstream-ca.crt",
      "-verify_hostname", hostname, "-purpose", "sslserver", "server.crt");
    for (const name of ["upstream-ca.crt", "server.crt", "server.key"])
      await put(join(inputs, name), await readFile(join(work, name)));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function verifyWriter(inputs: string, serviceHash?: string) {
  if (serviceHash !== undefined) {
    assert(typeof serviceHash === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(serviceHash));
    assert(!await present(join(inputs, "swarm-auth.txt")), "private_live_direct_token");
  }
}

/** Check only an existing set. Return verification must never enter key creation. */
export async function verifyHostIdentities(saved: HostIdentities, input: {
  inputs: string; roles: string; hostname: string; communityKey?: string; serviceHash?: string;
}) {
  const { inputs, roles, hostname, serviceHash } = input;
  await verifyWriter(inputs, serviceHash);
  requireHostIdentities(saved, hostname);
  assert(input.communityKey === undefined || input.communityKey === saved.communityKey, "host_setup_community_key_changed");
  for (const name of ACCOUNTS)
    assert(await keyAddress(join(inputs, name + ".hex")) === saved.addresses[name], "host_setup_identities_changed");
  for (const name of ["channel", "media", "speech", "publisher"]) (await secret(join(roles, name + ".bin"), 32)).fill(0);
  (await secret(join(inputs, "readback.key"), 64)).fill(0);
  const token = serviceHash === undefined ? await secret(join(inputs, "swarm-auth.txt"), 64) : undefined;
  const tokenHash = token ? hash(token) : serviceHash;
  token?.fill(0);
  const authority = await readFile(join(inputs, "upstream-ca.crt"));
  assert(tokenHash === saved.swarmTokenSha256 && hash(authority) === saved.upstreamCaSha256, "host_setup_identities_changed");
  const served = await readFile(join(inputs, "server.crt"));
  requireServerCertificate(served, authority, hostname);
  // Without this the site itself would stop at its first start.
  assert(certificateFits(await readFile(join(inputs, "server.key")), served), "host_setup_identities_changed");
}

/** Run once. A completed set is checked and reported again. A partial set is
 * refused, because replacing one key would break whatever already uses it. */
export async function createHostIdentities(input: {
  record: string; inputs: string; roles: string; hostname: string; communityKey?: string; serviceHash?: string;
}): Promise<HostIdentities> {
  const { inputs, roles, hostname } = input;
  for (const directory of [input.record, inputs, roles]) await privateDirectory(directory);
  const record = join(input.record, RECORD);
  const { serviceHash } = input;
  const files = [
    ...["channel", "media", "speech", "publisher"].map(name => join(roles, name + ".bin")),
    ...ACCOUNTS.map(name => join(inputs, name + ".hex")),
    ...["readback.key", "swarm-auth.txt", "upstream-ca.crt", "server.crt", "server.key"].map(name => join(inputs, name)),
  ];
  if (await present(record)) {
    const saved = await readPrivateJSON<HostIdentities>(record);
    await verifyHostIdentities(saved, input);
    return saved;
  }
  await verifyWriter(inputs, serviceHash);
  for (const file of files) assert(!(await present(file)), "host_setup_identities_incomplete");
  const communityKey = bytes32(input.communityKey ?? "0x" + randomBytes(32).toString("hex"));
  assert(!/^0x0+$/.test(communityKey), "host_setup_community_key_invalid");
  for (const name of ["channel", "media", "speech"]) await put(join(roles, name + ".bin"), randomBytes(32));
  await put(join(inputs, "readback.key"), randomBytes(32).toString("hex"));
  let swarmTokenSha256 = serviceHash;
  if (swarmTokenSha256 === undefined) {
    const token = randomBytes(32).toString("hex");
    await put(join(inputs, "swarm-auth.txt"), token);
    swarmTokenSha256 = hash(token);
  }
  const addresses = {} as HostIdentities["addresses"];
  for (const name of ACCOUNTS) {
    const key = generatePrivateKey();
    await put(join(inputs, name + ".hex"), key);
    if (name === "publisher") await put(join(roles, "publisher.bin"), Buffer.from(key.slice(2), "hex"));
    addresses[name] = privateKeyToAccount(key).address.toLowerCase();
  }
  await certificate(inputs, hostname);
  const identities: HostIdentities = {
    schema: "pirate.web2-host-identities/1", hostname, communityKey,
    communityId: directoryInstanceId(6343, communityKey),
    durableScope: randomBytes(32).toString("hex"),
    rewardsProgramId: bytes32("0x" + randomBytes(32).toString("hex")),
    addresses, swarmTokenSha256,
    upstreamCaSha256: hash(await readFile(join(inputs, "upstream-ca.crt"))),
  };
  // The record is last, so its presence means that every file above is complete.
  for (const directory of [inputs, roles]) await syncDirectory(directory);
  await put(record, JSON.stringify(identities) + "\n");
  await syncDirectory(input.record);
  return identities;
}

/** The optional account that opens and seals drawings. The final name appears
 * only when its bytes are complete, so a retry reads the same key and never
 * replaces it. `stateRoots` are the captured state and release directories. */
export async function createDrawingSender(directory: string, stateRoots: readonly string[]) {
  await privateDirectory(directory);
  const file = join(directory, DRAWING), pending = file + ".new";
  for (const root of stateRoots)
    assert(file !== root && !file.startsWith(root + "/"), "host_setup_drawing_key_location_refused");
  if (await present(pending)) {
    // Either the link below was made, or this key was never published or used.
    if (await present(file)) {
      const [a, b] = [await lstat(pending), await lstat(file)];
      assert(a.dev === b.dev && a.ino === b.ino, "host_setup_drawing_key_conflict");
    }
    await unlink(pending);
    await syncDirectory(directory);
  }
  if (!(await present(file))) {
    await put(pending, generatePrivateKey());
    await link(pending, file); // Fails if the final name exists.
    await unlink(pending);
    await syncDirectory(directory);
  }
  return { drawingKeyFile: file, drawingWallet: await keyAddress(file) };
}

/** The self-signed certificate for one Handshake name. Its TLSA record pins the
 * key and not an expiry, so it lasts 30 years. The certificate appears last. A
 * key without one was never reported and is replaced. A finished pair is
 * checked and reported again. */
export async function createRedirectLeaf(directory: string, hostname: string): Promise<HnsRedirectTls> {
  const hnsHostname = requireRedirectName(hostname);
  await privateDirectory(directory);
  const tlsCertFile = join(directory, "leaf.pem"), tlsKeyFile = join(directory, "leaf.key");
  if (!(await present(tlsCertFile))) {
    const work = await mkdtemp("/dev/shm/web2-redirect-"), pending = tlsCertFile + ".new";
    const openssl = (...args: string[]) =>
      run("/usr/bin/openssl", args, { cwd: work, env: { PATH: "/usr/bin:/bin" }, timeout: 60_000 });
    try {
      // The name can be longer than a common name allows, so only the SAN has it.
      await openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-sha256",
        "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/O=handshake-redirect");
      await writeFile(join(work, "ext"), ["basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature",
        "extendedKeyUsage=serverAuth", `subjectAltName=DNS:${hnsHostname}`, ""].join("\n"));
      await openssl("x509", "-req", "-days", "10950", "-sha256", "-signkey", "leaf.key",
        "-set_serial", "0x" + randomBytes(16).toString("hex"), "-extfile", "ext", "-in", "leaf.csr", "-out", "leaf.pem");
      for (const path of [pending, tlsKeyFile]) await rm(path, { force: true });
      await put(tlsKeyFile, await readFile(join(work, "leaf.key")));
      await put(pending, await readFile(join(work, "leaf.pem")));
      await syncDirectory(directory);
      await rename(pending, tlsCertFile);
      await syncDirectory(directory);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  const pem = await readFile(tlsCertFile);
  const leaf = { hnsHostname, tlsCertFile, tlsKeyFile, tlsCertSha256: hash(pem),
    allowedSpkiSha256: [spkiSha256OfCertificate(new X509Certificate(pem))] };
  await verifyRedirectLeaf(leaf);
  return leaf;
}

/** For the names page. One folder for each name: a certificate, once shown, is never replaced. */
export async function hostRedirect(redirects: string, name: string) {
  const folder = join(redirects, requireRedirectName(name));
  await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  return createRedirectLeaf(folder, name);
}

/** What the operator publishes in the Handshake zone. Everything is public. */
export function redirectRecords(leaf: HnsRedirectTls, serverIpv4: string) {
  return [`${leaf.hnsHostname}. A ${serverIpv4}`,
    ...leaf.allowedSpkiSha256.map(spki => `${entranceTlsaOwner(leaf.hnsHostname)} TLSA 3 1 1 ${spki}`)];
}

export function requireServiceCredential(bytes: Buffer) {
  assert(/^[A-Za-z0-9_-]{43}$/.test(bytes.toString("latin1")), "host_setup_key_file_invalid");
}
/** The publishing credential. Only its digest is shown, for the service issuer. */
export async function createServiceCredential(file: string) {
  await privateDirectory(dirname(file));
  if (!(await present(file))) {
    await put(file, randomBytes(32).toString("base64url"));
    await syncDirectory(dirname(file));
  }
  const bytes = await secret(file, 43);
  try {
    requireServiceCredential(bytes);
    return { ref: "service-auth", generation: 1, sha256: "0x" + createHash("sha256").update(bytes).digest("hex") };
  } finally {
    bytes.fill(0);
  }
}
