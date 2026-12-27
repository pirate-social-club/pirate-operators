import assert from "node:assert/strict";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath, type FileHandle } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeHostname } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import {
  parseEntranceHostname,
  validateEntranceLeafCertificate,
} from "../../packages/community-names/hns-entrance-records.ts";
import { canonical as canonicalJson, object } from "../../packages/community/common.ts";
import { hash, privateDirectory, privateFile, rawDigest } from "./backend-state.ts";
import {
  hnsEntranceTlsFrom, hnsRedirectTlsFrom, openRegularNoSymlinkFile, probeEntranceHttps, requireDestinationIdentity,
  validateHnsHostname, type HnsRedirectTls,
} from "./hns-redirect-entrance.ts";
import { requireCanonicalTrust } from "./primary-admission.ts";
import type { PublicIngress } from "./public-ingress.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

/** The start with the redirect failed and left no child behind. The cause is
 * its certificate, its key, the port floor or anything after the child began.
 * A start then serves Web2 without the redirect. */
export class HnsRedirectFault extends Error {
  readonly code?: string;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "hns_redirect_unavailable", { cause });
    this.name = "HnsRedirectFault";
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string") this.code = code;
  }
}

async function redirectOnly<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (cause) {
    throw new HnsRedirectFault(cause);
  }
}

/** A fault's text can contain a path, so only a fixed code is reported. */
export function redirectFaultReason(fault: HnsRedirectFault): string {
  return /^[a-z][a-z0-9]*_[a-z0-9_]+(?=[:\s]|$)/.exec(fault.message)?.[0] ??
    (fault.code && /^[A-Z][A-Z0-9_]+$/.test(fault.code) ? fault.code : "hns_redirect_unavailable");
}

/** One line for the service journal. */
export const reportRedirectDisabled = (hnsHostname: string, reason: string) =>
  process.stderr.write(JSON.stringify({ level: "error", event: "hns_redirect_disabled", hnsHostname, reason,
    action: "continue_without_redirect" }) + "\n");

/** The exact names that the entrance, URL parsing and DNS all read alike. */
export function requireRedirectName(value: unknown): string {
  const name = validateHnsHostname(value);
  assert(
    parseEntranceHostname(name).hostname === name && new URL("https://" + name).hostname === name &&
      !isIP(name) && !name.endsWith(".localhost"),
    "shared_ingress_address_invalid",
  );
  return name;
}

export function sharedRedirectFrom(value: unknown, p: PublicIngress): HnsRedirectTls {
  const h = hnsRedirectTlsFrom(value, p.origin);
  const web = new URL(p.origin);
  const name = h.hnsHostname;
  assert(
    normalizeHostname(web.hostname) === web.hostname && !isIP(web.hostname) &&
      !web.hostname.endsWith(".localhost") &&
      Number(web.port || 443) === p.httpsPort &&
      requireRedirectName(name) !== p.upstreamServerName,
    "shared_ingress_address_invalid",
  );

  requireEntrancePaths(p, h);
  return h;
}

export function hasManualEntrance(p: PublicIngress) {
  return p.tls?.kind === "hns-primary" || Object.hasOwn(p, "hnsRedirect");
}

export function manualEntrance(p: PublicIngress) {
  return p.tls?.kind === "hns-primary" ? p.tls.entrance : p.hnsRedirect;
}

/** A signed policy can describe a primary even while installation is disabled.
 * Check its selection before using any of its files or offering another name. */
export function policyPrimary({ ingress, origin }: Pick<Web2RuntimeBindingPolicy, "ingress" | "origin">) {
  if (ingress?.tls?.kind !== "hns-primary") return undefined;
  assert(origin === ingress.origin && !Object.hasOwn(ingress, "hnsRedirect") && !Object.hasOwn(ingress, "writer"),
    "hns_primary_selection_invalid");
  const entrance = hnsEntranceTlsFrom(ingress.tls.entrance);
  requirePrimarySelection(ingress);
  return entrance;
}

export function requirePrimarySelection(p: PublicIngress) {
  assert(p.tls.kind === "hns-primary");
  const h = p.tls.entrance, name = requireRedirectName(h.hnsHostname);
  assert(p.origin === "https://" + name && name === p.upstreamServerName &&
    p.httpPort === 80 && p.httpsPort === 443 && !p.writer && !p.hnsRedirect,
    "hns_primary_selection_invalid");
  requireEntrancePaths(p, h);
}

function requireEntrancePaths(p: PublicIngress, h: HnsRedirectTls) {
  const name = h.hnsHostname;
  // Caddy expands environment references before parsing even quoted tokens.
  const files = [p.executable, p.configurationFile, p.upstreamCaFile, h.tlsCertFile, h.tlsKeyFile];
  assert(
    new Set(files).size === files.length &&
      [...files, p.dataDirectory].every(path =>
        path === resolve(path) && !/[^a-zA-Z0-9_+.@/-]/.test(path)) &&
      files.every(path => path !== p.dataDirectory && !path.startsWith(p.dataDirectory + "/")),
    "shared_ingress_path_invalid",
  );
  if (p.tls.kind === "public-acme") {
    assert(p.httpPort === 80 && p.httpsPort === 443, "shared_ingress_public_ports_required");
    assert(
      !/[{}"\\\x00-\x1f\x7f]/.test(p.tls.directory + (p.tls.email ?? "")) &&
        new URL(p.tls.directory).hostname !== name,
      "shared_ingress_issuer_invalid",
    );
  }
  for (const dir of [dirname(h.tlsCertFile), dirname(h.tlsKeyFile)]) {
    for (const path of [p.dataDirectory, p.configurationFile, p.upstreamCaFile, p.executable])
      requireDisjoint(dir, path);
  }
}

const limit = 65536;
/** One slow host must not lose the redirect while Web2 alone would still wait. */
export const INGRESS_START_MS = 30_000;

const openLeaf = (h: HnsRedirectTls, files: FileHandle[]) => redirectOnly(readLeaf(h, files));

async function readLeaf(h: HnsRedirectTls, files: FileHandle[]) {
  await privateDirectory(dirname(h.tlsKeyFile));
  await privateDirectory(dirname(h.tlsCertFile));
  const certFile = await openRegularNoSymlinkFile(h.tlsCertFile, limit, "hns_tls_cert_file_invalid");
  files.push(certFile);
  const info = await certFile.stat();
  assert(info.uid === process.getuid!() && !(info.mode & 0o022), "hns_tls_cert_file_invalid");
  const pem = await certFile.readFile();
  assert.equal(hash(pem), h.tlsCertSha256, "hns_tls_cert_changed");
  const cert = new X509Certificate(pem);
  const leaf = validateEntranceLeafCertificate({
    cert, expectedHostname: h.hnsHostname, minRemainingValidityMs: 3_600_000,
  });
  // The shared certificate cache must never learn another authority from this file.
  const cn = cert.toLegacyObject().subject.CN;
  assert(
    (!cn || cn === h.hnsHostname) && cert.subjectAltName === "DNS:" + h.hnsHostname &&
      (!cert.keyUsage || cert.keyUsage.includes("1.3.6.1.5.5.7.3.1")) &&
      pem.toString("utf8").replaceAll("\r\n", "\n").trim() === cert.toString().trim(),
    "shared_ingress_single_leaf_required",
  );
  assert(h.allowedSpkiSha256.includes(leaf.spkiSha256), "hns_tls_spki_pin_mismatch");
  const keyFile = await privateFile(h.tlsKeyFile, limit);
  files.push(keyFile);
  const key = await keyFile.readFile();
  try {
    // Refuse ambiguous bundles before two different PEM readers see the key.
    const marker = Buffer.from("-----BEGIN ");
    assert(key.indexOf(marker) === 0 && key.indexOf(marker, 1) === -1, "shared_ingress_single_key_required");
    const privateKey = createPrivateKey(key);
    assert(cert.checkPrivateKey(privateKey), "shared_ingress_key_mismatch");
    assert(["ec", "rsa", "ed25519"].includes(privateKey.asymmetricKeyType ?? ""),
      "shared_ingress_key_unsupported");
  } finally {
    key.fill(0);
  }
  return { peerCertSha256: hash(cert.raw), certificate: pem.toString("utf8") };
}

async function openUpstreamTrust(p: PublicIngress, files: FileHandle[]) {
  const ca = await openRegularNoSymlinkFile(p.upstreamCaFile, 2 ** 20, "ingress_upstream_trust_changed");
  files.push(ca);
  assert.equal(hash(await ca.readFile()), p.upstreamCaSha256, "ingress_upstream_trust_changed");
}

/** Read only the signed leaf. This checks identity, never authority to serve it. */
export async function primaryLocalEndpoint(h: HnsRedirectTls) {
  const files: FileHandle[] = [];
  try {
    const leaf = await readLeaf(h, files);
    return { ...leaf, address: "127.0.0.1", name: h.hnsHostname,
      identity: { tlsCertSha256: h.tlsCertSha256, allowedSpkiSha256: h.allowedSpkiSha256 } };
  } catch {
    throw new Error("hns_primary_identity_unavailable");
  } finally {
    await Promise.all(files.map(file => file.close()));
  }
}

export async function verifiedPrimaryIdentity(h: HnsRedirectTls) {
  return (await primaryLocalEndpoint(h)).identity;
}

export async function verifyRedirectLeaf(h: HnsRedirectTls) {
  const files: FileHandle[] = [];
  try {
    await openLeaf(h, files);
  } finally {
    await Promise.all(files.map(file => file.close()));
  }
}

export async function verifySharedInputs(p: PublicIngress) {
  const files: FileHandle[] = [];
  try {
    await openEntrance(p, files);
    await openUpstreamTrust(p, files);
  } finally {
    await Promise.all(files.map(file => file.close()));
  }
}

function openEntrance(p: PublicIngress, files: FileHandle[]) {
  if (p.tls.kind === "hns-primary") return readLeaf(p.tls.entrance, files);
  assert(p.hnsRedirect);
  return openLeaf(p.hnsRedirect, files);
}

export { requireCanonicalTrust };

export async function checkPrimaryIngress(p: PublicIngress, stopOwned?: () => Promise<void>) {
  try {
    requirePrimarySelection(p);
    await verifySharedInputs(p);
    requireCanonicalTrust(p);
  } catch (error) {
    // A denied or interrupted read proves nothing about the open files.
    // Missing, replaced and invalid inputs do require stopping this child.
    const { code, syscall } = error as NodeJS.ErrnoException;
    if (!syscall || !code || ["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "ENAMETOOLONG"].includes(code))
      await stopOwned?.();
    throw error;
  }
}

function requireDisjoint(dir: string, root: string) {
  assert(dir !== "/" && root !== "/" && dir !== root &&
    !dir.startsWith(root + "/") && !root.startsWith(dir + "/"), "shared_ingress_tls_exposed");
}

// Provisioning can run before the protected tree exists. Resolve its deepest
// existing parent too, so an alias followed by a missing suffix cannot hide overlap.
async function physicalPath(path: string) {
  for (let at = path; ; at = dirname(at)) {
    try {
      return resolve(await realpath(at), relative(at, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || at === "/") throw error;
      const entry = await lstat(at).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code !== "ENOENT") throw failure;
        return null;
      });
      assert(!entry, "shared_ingress_dangling_alias");
    }
  }
}

/** Separation only. Opening the leaf proves that its folders are private and
 * canonical, so a damaged folder disables the redirect and nothing else. */
export async function assertSharedDirectories(h: HnsRedirectTls, roots: readonly (string | undefined)[]) {
  const dirs = new Set([dirname(h.tlsCertFile), dirname(h.tlsKeyFile)]);
  for (const path of new Set(roots)) {
    if (path === undefined) continue;
    assert(isAbsolute(path) && resolve(path) === path, "shared_ingress_protected_path_invalid");
    for (const dir of dirs) requireDisjoint(dir, path);
    const physical = await physicalPath(path);
    for (const dir of dirs) requireDisjoint(dir, physical);
  }
}

/** Only a retained optional redirect may fail on restart without blocking
 * Web2. A primary always needs fresh inputs and independent authority. */
export async function verifySharedBinding(
  p: PublicIngress,
  policy: Omit<Web2RuntimeBindingPolicy, "issuedAt" | "expiresAt">,
  canonical?: { port: number; caFile: string },
  hostRoots: readonly string[] = [],
  leaf: "required" | "restart" = "required",
): Promise<string | undefined> {
  const primary = p.tls.kind === "hns-primary", h = manualEntrance(p);
  if (primary || policy.ingress?.tls?.kind === "hns-primary")
    assert(primary && h && canonicalJson(p) === canonicalJson(policy.ingress), "hns_primary_binding_changed");
  if (!h) return undefined;
  assert(
    p.origin === policy.origin && (!canonical ||
      (canonical.port === p.httpsPort && (primary || p.tls.kind === "public-acme"))),
    "shared_ingress_binding_changed",
  );
  const { graph, target, telegram, live, pirateNames } = policy;
  const bindings = [...graph.applicationBindings, ...graph.actors.flatMap(actor => actor.bindings)];
  const selections = [policy.privatePractice, policy.privatePracticeTemplate];
  const privateFiles = [
    graph.tls.keyFile, graph.tls.certificateFile, graph.readbackKeyFile,
    ...graph.secretBindings.map(b => b.path),
    ...selections.flatMap(selection => {
      const operator = selection?.learning?.karaokeOperator;
      return [operator?.signerKeyFile, operator?.operatorKeyFile, selection?.dance?.publisherKeyFile,
        selection?.rewards?.drawingKeyFile];
    }),
    ...(telegram?.enabled ? [
      telegram.speech?.mode === "direct-endpoint" ? telegram.speech.apiKeyFile : undefined,
      ...(telegram.mode === "wizard-managed" ? [] : [telegram.botTokenFile, telegram.webhookSecretFile]),
    ] : []),
    ...(live?.enabled ? [live.feedKeyFile, live.nodeAuthTokenFile] : []),
    ...(pirateNames?.enabled ? [pirateNames.signingKeyFile, pirateNames.publicKeyFile] : []),
  ];
  await assertSharedDirectories(h, [
    ...hostRoots, p.dataDirectory, dirname(p.configurationFile), canonical?.caFile,
    ...privateFiles, ...privateFiles.map(file => file && dirname(file)),
    policy.bindingDirectory, policy.nativeRuntimeDirectory, dirname(policy.currentAdmissionFile),
    policy.retiredBindingPolicyFile, target.stateRoot, target.maintenanceDirectory,
    target.resourceDirectory, target.outputDirectory, target.dockerConfig,
    target.docker, target.socket,
    ...target.allowedReadOnlyRoots, ...target.allowedWritableRoots,
    ...target.containers.flatMap(c => c.mounts.map(m => m.source)),
    graph.releaseRoot, ...Object.values(graph.stateRoots), graph.socket, graph.schemaPath,
    graph.migrationPlanFile, graph.coldPlanFile, graph.probePlanFile,
    ...bindings.map(b => b.file),
    ...selections.flatMap(selection => [
      selection?.learning?.karaokeOperator?.stateRoot, selection?.dance?.rendererStateRoot,
    ]),
    ...(telegram?.enabled ? [
      telegram.stateRoot, telegram.selectedPostFile, telegram.referenceAudioFile,
    ] : []),
  ]);
  if (primary) {
    await checkPrimaryIngress(p);
    assert(requireCanonicalTrust(p)?.hostFingerprint === policy.hostFingerprint, "hns_primary_binding_changed");
    return undefined;
  }
  try {
    await verifySharedInputs(p);
    return undefined;
  } catch (error) {
    if (leaf === "required" || !(error instanceof HnsRedirectFault)) throw error;
    return redirectFaultReason(error);
  }
}

/** Inherit the verified open files as Linux fds 3 through 7. A pathname
 * replacement after the last authority check cannot redirect Caddy's reads. */
export async function openSharedIngressFiles(p: PublicIngress, configuration: string) {
  const files: FileHandle[] = [];
  try {
    const { peerCertSha256 } = await openEntrance(p, files);
    await openUpstreamTrust(p, files);
    const config = await privateFile(p.configurationFile, limit);
    files.push(config);
    assert((await config.readFile()).equals(Buffer.from(configuration)), "original_ingress_configuration_changed");
    const binary = await openRegularNoSymlinkFile(p.executable, 256 * 2 ** 20, "ingress_binary_changed");
    files.push(binary);
    assert.equal(hash(await binary.readFile()), p.executableSha256, "ingress_binary_changed");
    return { files, peerCertSha256 };
  } catch (error) {
    await Promise.all(files.map(file => file.close()));
    throw error;
  }
}

export async function requireSharedPortAccess(primary = false) {
  const floor = (await readFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")).trim();
  assert(process.geteuid!() !== 0, "shared_ingress_nonroot_required");
  // The floor can rise at a reboot. Web2 alone still starts then, with the
  // capability that its unit has for this case.
  if (!/^\d+$/.test(floor) || Number(floor) > 80) {
    const error = Error("shared_ingress_unprivileged_port_start");
    throw primary ? error : new HnsRedirectFault(error);
  }
}

/** The service can hold CAP_NET_BIND_SERVICE for a start without the redirect.
 * The shared Caddy must not. Clearing the inheritable and ambient sets leaves
 * an ordinary account with no capability at all after the exec. */
export const withoutCapabilities = (command: string, args: readonly string[]) =>
  ["/usr/bin/setpriv", "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--", command, ...args] as const;

/** A successful loopback response can come from a different process.
 * Intersect the child's live socket descriptors with its namespace's TCP listeners. */
export async function verifySharedListeners(p: PublicIngress, pid: number) {
  const proc = "/proc/" + pid;
  // A local fixture may run as root. The public path never does.
  if (p.tls.kind !== "local-fixture-ca" || process.geteuid!() !== 0) {
    const status = await readFile(proc + "/status", "utf8");
    const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(status);
    assert(uid && Number(uid[1]) === process.geteuid!(), "shared_ingress_child_uid_changed");
    assert(["CapInh", "CapPrm", "CapEff", "CapAmb"].every(set => new RegExp(`^${set}:\\s*0+$`, "m").test(status)),
      "shared_ingress_child_capabilities_refused");
  }
  assert(await ownsIngressListeners(p, pid, [p.httpPort, p.httpsPort]), "shared_ingress_listener_not_owned");
}

export async function ownsIngressListeners(p: PublicIngress, pid: number, ports: readonly number[]) {
  try {
    return await checkListeners(p, pid, ports);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") throw Error("ingress_start_failed");
    if (code === "EACCES" || code === "EPERM") throw Error("ingress_listener_inspection_denied");
    throw error;
  }
}

/** Only after our own child is gone. A listener that remains is a foreign one. */
export async function ingressPortsInUse(p: PublicIngress) {
  return (await portListeners("/proc/self", [p.httpPort, p.httpsPort])).length > 0;
}

async function portListeners(proc: string, ports: readonly number[]) {
  const listeners: { address: string; port: number; socket: string }[] = [];
  for (const family of ["tcp", "tcp6"]) {
    const table = await readFile(proc + "/net/" + family, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (family === "tcp6" && error.code === "ENOENT") return "";
      throw error;
    });
    for (const line of table.split("\n")) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== "0A") continue;
      const [address, rawPort] = fields[1].split(":");
      const port = Number.parseInt(rawPort, 16);
      if (ports.includes(port)) listeners.push({ address, port, socket: "socket:[" + fields[9] + "]" });
    }
  }
  return listeners;
}

async function checkListeners(p: PublicIngress, pid: number, ports: readonly number[]) {
  const proc = "/proc/" + pid;
  const pending = new Set(ports);
  // Snapshot listeners first. Otherwise a new socket opened after the fd scan
  // could appear to belong to another process during a normal startup.
  const listeners = await portListeners(proc, ports);
  for (const { address, port } of listeners)
    if (p.tls.kind === "local-fixture-ca" || /^0+$/.test(address)) pending.delete(port);
  if (!listeners.length) return false;
  const sockets = new Set<string>();
  for (const fd of await readdir(proc + "/fd")) {
    try {
      const link = await readlink(proc + "/fd/" + fd);
      if (link.startsWith("socket:")) sockets.add(link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // SO_REUSEPORT allows two separate processes to serve the same address.
  for (const {port, socket} of listeners)
    assert(sockets.has(socket), "ingress_listener_not_owned_port_" + port);
  return pending.size === 0;
}

// This verifies what the pinned daemon served. It cannot authorize a name.
export function requirePrimaryAnswer(
  p: PublicIngress, communityId: string, peer: string,
  answer: Pick<Awaited<ReturnType<typeof probeEntranceHttps>>, "status" | "headers" | "body" | "peerCertSha256">,
) {
  assert(p.tls.kind === "hns-primary" && answer.status === 200 && answer.headers.location === undefined &&
    rawDigest(peer) && answer.peerCertSha256 === peer, "hns_primary_readback_failed");
  requireDestinationIdentity(object(JSON.parse(answer.body)), communityId, p.origin);
}

export async function confirmPrimary(p: PublicIngress, communityId: string, peer: string, signal: AbortSignal) {
  assert(p.tls.kind === "hns-primary");
  requireCanonicalTrust(p);
  const { hnsHostname, allowedSpkiSha256 } = p.tls.entrance;
  const answer = await probeEntranceHttps({
    connectHost: "127.0.0.1", connectPort: p.httpsPort, servername: hnsHostname, hostHeader: hnsHostname,
    path: "/.well-known/pirate-client.json", timeoutMs: INGRESS_START_MS, signal,
    enforceTls13AndPin: { expectedSan: hnsHostname, allowedSpkiPins: allowedSpkiSha256 },
  });
  requirePrimaryAnswer(p, communityId, peer, answer);
}

/** Process creation alone does not prove which leaf Caddy actually selected.
 * Only retry while the loopback listener has yet to bind. */
export const confirmSharedRedirect = (p: PublicIngress, peerCertSha256: string, exit: AbortSignal) =>
  redirectOnly(readbackRedirect(p, peerCertSha256, exit));

async function readbackRedirect(p: PublicIngress, peerCertSha256: string, exit: AbortSignal) {
  const h = p.hnsRedirect;
  assert(h);
  const late = AbortSignal.timeout(INGRESS_START_MS), signal = AbortSignal.any([exit, late]);
  const host = h.hnsHostname + (p.httpsPort === 443 ? "" : ":" + p.httpsPort);
  for (;;) {
    try {
      const result = await probeEntranceHttps({
        connectHost: "127.0.0.1", connectPort: p.httpsPort, servername: h.hnsHostname,
        hostHeader: host, path: "/_operator/shared-ingress?probe=1", timeoutMs: INGRESS_START_MS, signal,
        enforceTls13AndPin: { expectedSan: h.hnsHostname, allowedSpkiPins: h.allowedSpkiSha256 },
      });
      assert(
        result.peerCertSha256 === peerCertSha256 && result.status === 302 &&
          result.headers.location === p.origin + "/" && result.headers["cache-control"] === "no-store" &&
          !result.headers["set-cookie"],
        "shared_ingress_readback_failed",
      );
      return;
    } catch (error) {
      exit.throwIfAborted();
      if (late.aborted) throw Error("shared_ingress_start_timed_out");
      if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
      await delay(50, undefined, { signal: exit }).catch(() => exit.throwIfAborted());
    }
  }
}

// Both DNS names have already passed LDH validation. Escape the only regex
// metacharacter and anchor the whole authority, including any explicit port.
function authorityMatch(name: string, port: number, allowBare: boolean) {
  const suffix = allowBare ? "(:" + port + ")?" : ":" + port;
  return '{http.request.hostport}.matches("(?i)^' + name.replaceAll(".", "[.]") + suffix + '$")';
}

export function authorityGuard(name: string, port: number): string {
  return '  @wrongAuthority expression `!{http.request.tls.server_name}.matches("(?i)^' +
    name.replaceAll(".", "[.]") + '$") || !' + authorityMatch(name, port, port === 443) + '`\n';
}

export const manualTls = `  tls /proc/self/fd/3 /proc/self/fd/4 {
    protocols tls1.3
  }
`;

export function redirectSites(p: PublicIngress, h: HnsRedirectTls): string {
  const address = h.hnsHostname + (p.httpsPort === 443 ? "" : ":" + p.httpsPort);
  // Disable automatic HTTP redirects globally for this pair. Only the
  // canonical host gets a cleartext upgrade, never the manual TLS name.
  return `http://:${p.httpPort} {
  @canonical expression \`${authorityMatch(new URL(p.origin).hostname, p.httpPort, true)}\`
  redir @canonical ${p.origin}{uri} 308
  respond 421
}
https://${address} {
${manualTls}${authorityGuard(h.hnsHostname, p.httpsPort)}  route {
    respond @wrongAuthority 421
    header {
      Cache-Control "no-store"
      -Set-Cookie
    }
    redir ${p.origin}/ 302
  }
}
`;
}
