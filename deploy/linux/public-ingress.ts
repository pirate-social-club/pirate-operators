import assert from "node:assert/strict";
import {
  closeSync, constants, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync,
} from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, normalize, join } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { PassThrough } from "node:stream";
import type { TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import { bytes32, canonical, CommunityError, exact, hashJson, hashText, object } from "../../packages/community/common.ts";
import { recoverTypedDataAddress, type Hex } from "viem";
import {
  installationReadbackTypedData,
  parseInstallationReadbackProof,
  type Web2InstallationReadbackBinding,
} from "../../packages/community/web2-installation-readback.ts";
import type { Web2CommunityConfig } from "../../packages/community/web2-config-manifest.ts";
import {
  clearPrimaryWrites, primaryAdmission, primaryCa, primaryIdentity, primaryPlacement, type PrimaryIdentity, type PrimaryPlacement,
} from "./primary-admission.ts";
import { profileDigest } from "./profile-canonical.ts";
import { hnsEntranceTlsFrom, type HnsRedirectTls } from "./hns-redirect-entrance.ts";
import {
  assertSharedDirectories, authorityGuard, checkPrimaryIngress, confirmPrimary, manualEntrance, manualTls,
  requireCanonicalTrust, requirePrimarySelection, confirmSharedRedirect, HnsRedirectFault, INGRESS_START_MS,
  ingressPortsInUse, openSharedIngressFiles, ownsIngressListeners, redirectFaultReason, redirectSites,
  reportRedirectDisabled, requireSharedPortAccess, sharedRedirectFrom, verifySharedListeners, withoutCapabilities,
} from "./shared-ingress.ts";
import { phoneAddressFrom, type PhoneAddress } from "./phone-address.ts";
import { openPhoneEntrance, phoneSite } from "./phone-entrance.ts";
export { openPhoneEntrance };
import { writerIngressFrom, writerSites, type WriterIngress } from "./writer-ingress.ts";
import {
  dropUnfinishedName,
  hash,
  privateDirectory,
  processIdentity,
  sameProcess,
  syncDirectory,
  writePrivateFileOnce,
  type OperationLease,
} from "./backend-state.ts";
import {
  createStaleSafeWaitingError,
  isStaleSafeError,
  type Web2InstallationAuthorizationEvidence,
  type Web2EnrollmentEvidence,
} from "./web2-profile-authority.ts";

type IngressTerminal = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};
/** The original child remains reachable if native lifetime inspection itself
 * fails. This is custody for cleanup, never authority to start another child. */
export class IngressStartupFailure extends AggregateError {
  readonly custody: {
    pid: number | undefined;
    terminal: Promise<IngressTerminal>;
    stop(): Promise<IngressTerminal>;
  };
  constructor(errors: unknown[], custody: IngressStartupFailure["custody"]) {
    super(errors, "ingress_start_failed_custody_retained");
    this.custody = custody;
  }
}

export interface PublicIngress {
  schema: "pirate.linux-public-ingress/1";
  origin: string;
  upstream: string;
  upstreamServerName: string;
  upstreamCaFile: string;
  upstreamCaSha256: string;
  executable: string;
  executableSha256: string;
  configurationFile: string;
  dataDirectory: string;
  httpPort: number;
  httpsPort: number;
  hnsRedirect?: HnsRedirectTls;
  writer?: WriterIngress;
  phone?: PhoneAddress;
  tls:
    | { kind: "public-acme"; directory: string; email?: string }
    | { kind: "hns-primary"; entrance: HnsRedirectTls; placement?: PrimaryPlacement }
    | { kind: "local-fixture-ca" };
}
const absolute = (value: unknown) => {
  assert(
    typeof value === "string" &&
      isAbsolute(value) &&
      normalize(value) === value &&
      value !== "/" &&
      !/[\x00-\x1f\x7f]/.test(value),
    "canonical_ingress_path_required",
  );
  return value;
};
export function publicIngressFrom(value: unknown): PublicIngress {
  const row = object(structuredClone(value));
  const shared = Object.hasOwn(row, "hnsRedirect");
  exact(row, [
    "schema",
    "origin",
    "upstream",
    "upstreamServerName",
    "upstreamCaFile",
    "upstreamCaSha256",
    "executable",
    "executableSha256",
    "configurationFile",
    "dataDirectory",
    "httpPort",
    "httpsPort",
    "tls",
    ...(shared ? ["hnsRedirect"] : []),
    ...(Object.hasOwn(row, "phone") ? ["phone"] : []),
    ...(Object.hasOwn(row, "writer") ? ["writer"] : []),
  ]);
  assert(row.schema === "pirate.linux-public-ingress/1");
  const origin = httpsOrigin(row.origin),
    publicUrl = new URL(origin),
    upstream = httpsOrigin(row.upstream),
    u = new URL(upstream);
  assert(
    u.hostname === "127.0.0.1" && u.port && upstream !== origin,
    "private_loopback_https_upstream_required",
  );
  assert(
    typeof row.upstreamServerName === "string" &&
      /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(row.upstreamServerName) &&
      row.upstreamServerName.length <= 253,
    "exact_upstream_tls_name_required",
  );
  const digest = (v: unknown) => {
    assert(
      typeof v === "string" && /^[a-f0-9]{64}(?![\s\S])/.test(v),
      "explicit_ingress_pin_required",
    );
    return v;
  };
  const port = (v: unknown) => {
    assert(
      typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 65535,
    );
    return v;
  };
  const httpPort = port(row.httpPort),
    httpsPort = port(row.httpsPort);
  assert(
    httpPort !== httpsPort &&
      Number(u.port) !== httpPort &&
      Number(u.port) !== httpsPort,
    "separate_ingress_ports_required",
  );
  const t = object(row.tls);
  let tls: PublicIngress["tls"];
  if (t.kind === "public-acme") {
    const hasEmail = Object.hasOwn(t, "email"),
      email = t.email;
    exact(t, hasEmail ? ["kind", "directory", "email"] : ["kind", "directory"]);
    assert(typeof t.directory === "string");
    const issuer = new URL(t.directory);
    assert(
      issuer.protocol === "https:" &&
        !issuer.username &&
        !issuer.password &&
        !issuer.hash &&
        !issuer.search &&
        !/[\s\\]/.test(t.directory) &&
        (!hasEmail ||
          (typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))),
      "explicit_acme_issuer_required",
    );
    assert(
      !publicUrl.port &&
        !["localhost", "127.0.0.1", "[::1]"].includes(publicUrl.hostname),
      "public_dns_origin_required",
    );
    tls = {
      kind: t.kind,
      directory: t.directory,
      ...(typeof email === "string" ? { email } : {}),
    };
  } else if (t.kind === "hns-primary") {
    const placed = Object.hasOwn(t, "placement");
    exact(t, ["kind", "entrance", ...(placed ? ["placement"] : [])]);
    assert(!shared && !Object.hasOwn(row, "writer"), "hns_primary_selection_invalid");
    tls = { kind: t.kind, entrance: hnsEntranceTlsFrom(t.entrance),
      ...(placed ? { placement: primaryPlacement(t.placement) } : {}) };
  } else {
    exact(t, ["kind"]);
    assert(t.kind === "local-fixture-ca", "explicit_tls_mode_required");
    tls = { kind: t.kind };
  }
  const ingress: PublicIngress = {
    schema: row.schema,
    origin,
    upstream,
    upstreamServerName: row.upstreamServerName,
    upstreamCaFile: absolute(row.upstreamCaFile),
    upstreamCaSha256: digest(row.upstreamCaSha256),
    executable: absolute(row.executable),
    executableSha256: digest(row.executableSha256),
    configurationFile: absolute(row.configurationFile),
    dataDirectory: absolute(row.dataDirectory),
    httpPort,
    httpsPort,
    tls,
  };
  if (tls.kind === "hns-primary") requirePrimarySelection(ingress);
  if (Object.hasOwn(row, "phone")) {
    assert(tls.kind === "hns-primary", "phone_primary_required");
    ingress.phone = phoneAddressFrom(row.phone);
  }
  if (shared) ingress.hnsRedirect = sharedRedirectFrom(row.hnsRedirect, ingress);
  if (Object.hasOwn(row, "writer")) ingress.writer = writerIngressFrom(row.writer, ingress);
  return ingress;
}

// The primary has five pinned inputs on descriptors 3..7. Each new launch
// also gets its own empty directory on 8. Only the two local readbacks may
// reach the app before this child's authority and served identity agree.
// Match the escaped path before any query, like the app's URL.pathname.
// Caddy's path() folds case and its uri.path placeholder decodes escapes.
const primaryWait = [
  "  @starting expression `!file({'root': '/proc/self/fd/8', 'try_files': ['ready']})" +
    " && !(remote_ip('127.0.0.1') && method('GET')" +
    " && {http.request.orig_uri}.matches('^/[.]well-known/pirate-(client|community)[.]json([?]|$)'))" +
    " && !(method('GET') && file({'root': '/proc/self/fd/8', 'try_files': ['challenge']})" +
    " && {http.request.orig_uri}.matches('^/[.]well-known/pirate-community[.]json[?]enrollmentId={$PRIMARY_ENROLLMENT:disabled}" +
    "&communityId={$PRIMARY_COMMUNITY:disabled}&installationId={$PRIMARY_INSTALLATION:disabled}&nonce=0x" + "[0-9a-f]".repeat(64) + "$'))`",
  "  handle @starting {",
  "    respond 503",
  "  }",
  "",
].join("\n");

/** Per-start state only. A previous child's marker, including one left by
 * a power cut, can never release another listener. Use the same open directory
 * as the child and never walk a replacement directory to create the marker. */
export function primaryStartupGate(directory: string) {
  const path = mkdtempSync(join(directory, ".primary-"));
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (failure) {
    rmdirSync(path);
    throw failure;
  }
  const ready = `/proc/self/fd/${fd}/ready`;
  const challenge = `/proc/self/fd/${fd}/challenge`;
  let released = false, disposed = false, listening = false;
  return {
    fd,
    challenge() {
      assert(!disposed && !listening);
      closeSync(openSync(challenge, "wx", 0o600));
      listening = true;
    },
    closeMembers() {
      if (released && !disposed) unlinkSync(ready);
      released = false;
    },
    release() {
      assert(!disposed && !released, "primary_start_already_settled");
      const marker = openSync(ready, "wx", 0o600);
      released = true;
      closeSync(marker);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (released) unlinkSync(ready);
        if (listening) unlinkSync(challenge);
      } finally {
        closeSync(fd);
        rmdirSync(path);
      }
    },
  };
}

export function renderPublicIngress(value: unknown): string {
  const p = publicIngressFrom(value),
    q = JSON.stringify;
  const shared = manualEntrance(p), primary = p.tls.kind === "hns-primary";
  let issuer = "", siteTls = "";
  if (p.tls.kind === "public-acme") {
    if (shared) {
      // Scope the selected issuer to Web2. Caddy skips automation for the
      // exact name covered by the separately loaded manual certificate.
      siteTls = `  tls {
    issuer acme {
      dir ${q(p.tls.directory)}${p.tls.email ? "\n      email " + q(p.tls.email) : ""}
    }
  }
`;
    } else {
      issuer = `\n  acme_ca ${q(p.tls.directory)}`;
      if (p.tls.email) issuer += `\n  email ${q(p.tls.email)}`;
    }
  } else {
    siteTls = primary ? manualTls : "  tls internal\n";
  }
  const options = shared ? `  # signed ingress ${hash(canonical(p))}
  auto_https ${primary && !p.phone ? "off" : "disable_redirects"}${p.phone ? "\n  default_sni " + p.phone.ipv4 : ""}
` : "";
  const otherSites = primary ? "http://:80 {\n  respond 421\n}\n" :
    p.hnsRedirect ? redirectSites(p, p.hnsRedirect) : "";
  const guard = shared ? authorityGuard(new URL(p.origin).hostname, p.httpsPort) +
    "  handle @wrongAuthority {\n    respond 421\n  }\n" : "";
  return `{
  admin off
  persist_config off
${options}${p.tls.kind === "local-fixture-ca" ? "  default_bind 127.0.0.1\n" : ""}  skip_install_trust
  grace_period 5s
  http_port ${p.httpPort}
  https_port ${p.httpsPort}
  storage file_system ${q(p.dataDirectory)}
  servers {
    strict_sni_host ${p.phone ? `insecure_off
    protocols h1 h2` : "on"}
  }
${issuer}
}
${q(p.origin)} {
${siteTls}${guard}  @private path /_operator /_operator/*${p.phone ? " /api/named/actions/*" : ""}
  handle @private {
    respond 404
  }
${primary ? primaryWait : ""}  map {http.request.remote.host} {setup_peer} {
    127.0.0.1 loopback
    default external
  }
  @compressible {
    not path /api/public/posts/*/audio
    not header Range *
  }
  handle {
    encode @compressible zstd gzip
    reverse_proxy ${q(p.upstream)} {
      header_up Host ${q(new URL(p.origin).host)}
      header_up -Forwarded
      header_up -X-Forwarded-*
      header_up -CF-Connecting-IP
      header_up -X-Pirate-Native-Request
      header_up -X-Pirate-Readback-Key
      header_up -X-Pirate-Private-Forwarder
      header_up X-Pirate-Setup-Peer {setup_peer}
      transport http {
        tls_trust_pool file ${q(shared ? "/proc/self/fd/5" : p.upstreamCaFile)}
        tls_server_name ${q(p.upstreamServerName)}
      }
    }
  }
}
${otherSites}${p.phone ? phoneSite(p.phone) : ""}${p.writer ? writerSites(p, p.writer, siteTls) : ""}`;
}

/** Exact retained configuration; an existing file is re-synced, never replaced. */
export async function retainPublicIngress(
  value: unknown,
  lease: OperationLease,
) {
  const p = publicIngressFrom(value),
    bytes = Buffer.from(renderPublicIngress(p));
  await lease.assertHeld();
  if (p.tls.kind === "hns-primary") {
    await assertSharedDirectories(p.tls.entrance, [lease.directory, dirname(p.configurationFile)]);
    await checkPrimaryIngress(p);
  }
  await privateDirectory(p.dataDirectory);
  await privateDirectory(dirname(p.configurationFile));
  // An optional redirect may be retained even when its leaf is unavailable.
  if (p.hnsRedirect)
    await assertSharedDirectories(p.hnsRedirect, [lease.directory, dirname(p.configurationFile)]);
  assert(
    (await realpath(p.upstreamCaFile)) === p.upstreamCaFile &&
      hash(await readFile(p.upstreamCaFile)) === p.upstreamCaSha256,
    "ingress_upstream_trust_changed",
  );
  try {
    await writePrivateFileOnce(p.configurationFile, bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await dropUnfinishedName(p.configurationFile);
    assert(
      info.isFile() &&
        info.nlink === 1 &&
        !(info.mode & 0o077) &&
        info.uid === process.getuid!(),
    );
    const file = await open(
      p.configurationFile,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      assert(
        (await file.readFile()).equals(bytes),
        "original_ingress_configuration_changed",
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(dirname(p.configurationFile));
  }
  await lease.assertHeld();
  return { configurationFile: p.configurationFile, sha256: hash(bytes) };
}

/** Web2 alone, from the same signed selection. Its configuration is a second
 * file, named by the whole selection, so the signed one is never replaced and
 * a later selection never meets an older copy. */
function withoutRedirect({ hnsRedirect: _, ...web }: PublicIngress): PublicIngress {
  const selection = hash(canonical({ ...web, hnsRedirect: _ })).slice(0, 16);
  return { ...web, configurationFile: `${web.configurationFile}.web2-only-${selection}` };
}

/** A start that fails with the redirect never stops Web2. It is cleaned up and
 * tried once more without the redirect. The next start tries both again. The
 * retained record lets the host inspection show which one is running. */
export async function startPublicIngress(
  value: unknown,
  lease: OperationLease,
  assertCurrent: () => Promise<unknown>,
  communityId?: string,
  readback?: PrimaryReadback,
  currentProof?: () => Promise<PrimaryReadback>,
  /** Called without waiting, right before members are shut out or the listener
   * is stopped, and when it has ended by itself. */
  closing?: () => void,
) {
  const p = publicIngressFrom(value);
  try {
    return await launchPublicIngress(p, lease, assertCurrent, communityId, readback, currentProof, closing);
  } catch (error) {
    // This type also means that no child remains. Uncertain custody has its own.
    if (!p.hnsRedirect || !(error instanceof HnsRedirectFault)) throw error;
    await assertCurrent();
    await lease.assertHeld();
    const { hnsHostname } = p.hnsRedirect;
    // An occupied port is no fault of the name, and Web2 alone needs it too.
    const inUse = await ingressPortsInUse(p);
    const reason = inUse ? "ingress_port_in_use" : redirectFaultReason(error);
    if (inUse) process.stderr.write(JSON.stringify({ level: "error", event: reason, hnsHostname, reason,
      action: "retry_without_redirect" }) + "\n");
    await lease.record("public-ingress-redirect-disabled", { hnsHostname, reason });
    const web = await launchPublicIngress(withoutRedirect(p), lease, assertCurrent);
    if (!inUse) reportRedirectDisabled(hnsHostname, reason);
    return web;
  }
}

/** Foreground child of the actual installer/service owner. No detached daemon,
 * systemd mutation, root privilege change or automatic restart is performed. */
async function launchPublicIngress(
  value: unknown,
  lease: OperationLease,
  assertCurrent: () => Promise<unknown>,
  communityId?: string,
  readback?: PrimaryReadback,
  currentProof?: () => Promise<PrimaryReadback>,
  closing?: () => void,
) {
  const p = publicIngressFrom(value);
  if (p.hnsRedirect && p.tls.kind === "public-acme") await requireSharedPortAccess();
  await retainPublicIngress(p, lease);
  const entrance = manualEntrance(p);
  if (p.tls.kind === "hns-primary") {
    assert(communityId, "hns_primary_community_required");
    assert(readback, "hns_primary_evidence_required");
    await requireSharedPortAccess(true);
  }
  // Shared starts verify the executable on the descriptor used for exec
  // after the last awaited authority check.
  if (!entrance) {
    assert(
      (await realpath(p.executable)) === p.executable &&
        hash(await readFile(p.executable)) === p.executableSha256,
      "ingress_binary_changed",
    );
  }
  await lease.assertHeld();
  await lease.record("public-ingress-start-intent", {
    executableSha256: p.executableSha256,
    origin: p.origin,
    configurationSha256: hash(renderPublicIngress(p)),
    tlsMode: p.tls.kind,
  });
  await assertCurrent();
  if (entrance) await lease.assertHeld();
  // Values come only from the authenticated plan, never the parent environment.
  const ids = p.tls.kind === "hns-primary" && readback && primaryIdentity(readback.kind === "installation"
    ? { ...readback.probe.configuration, enrollmentId: readback.probe.enrollmentId } : readback.identity!);
  if (ids) {
    assert.equal(ids.communityId, communityId, "hns_primary_community_changed");
    await clearPrimaryWrites(p);
  }
  const shared = entrance ? await openSharedIngressFiles(p, renderPublicIngress(p)) : undefined;
  const files = shared?.files ?? [];
  const closeFiles = () => Promise.all(files.map(file => file.close()));
  const [command, ...args] = shared
    ? withoutCapabilities("/proc/self/fd/7", ["run", "--config", "/proc/self/fd/6", "--adapter", "caddyfile"])
    : [p.executable, "run", "--config", p.configurationFile, "--adapter", "caddyfile"] as const;
  let gate: ReturnType<typeof primaryStartupGate> | undefined;
  let phone: Awaited<ReturnType<typeof openPhoneEntrance>> | undefined;
  const launch = () => spawn(
    command,
    args,
    {
      cwd: p.dataDirectory,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: p.dataDirectory,
        XDG_DATA_HOME: p.dataDirectory,
        XDG_CONFIG_HOME: p.dataDirectory,
        TZ: "UTC",
        ...(ids ? { PRIMARY_ENROLLMENT: ids.enrollmentId, PRIMARY_COMMUNITY: ids.communityId,
          PRIMARY_INSTALLATION: ids.installationId } : {}),
      },
      stdio: ["ignore", "inherit", phone ? "pipe" : "inherit", ...files.map(file => file.fd), ...(gate ? [gate.fd] : [])],
    },
  );
  let child: ReturnType<typeof launch>;
  const diagnostics = p.phone && new PassThrough();
  try {
    if (p.tls.kind === "hns-primary") {
      assert.equal(files.length, 5);
      gate = primaryStartupGate(lease.directory);
      if (p.phone) {
        phone = await openPhoneEntrance(p, gate.fd, lease, communityId!);
        phone.closeMembers();
      }
    }
    child = launch();
    if (phone && diagnostics) phone.observe(child.stderr!.pipe(diagnostics));
  } catch (error) {
    try { await phone?.close(); gate?.dispose(); }
    finally { await closeFiles(); }
    throw p.hnsRedirect ? new HnsRedirectFault(error) : error;
  }
  // Capture errors without an unhandled rejection while startup is journalling.
  const terminal = new Promise<IngressTerminal>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) =>
      resolve({ code: null, signal: null, error }),
    );
  });
  let draining: Promise<void> | undefined;
  function drainPhone() {
    if (!phone || draining) return draining;
    // If custody remains uncertain, stop observing without closing the child's
    // pipe. No later certificate line can append to the queue being flushed.
    const ended = diagnostics && !diagnostics.readableEnded ? once(diagnostics, "end") : undefined;
    if (diagnostics && !diagnostics.writableEnded) {
      child.stderr!.unpipe(diagnostics).resume();
      diagnostics.end();
    }
    return draining = Promise.resolve(ended).then(() => phone!.close());
  }
  // Exit drives the signal deadlines. Close also accounts for trailing stderr.
  // Keep one cleanup even when the child exits before anyone calls stop.
  const cleanup = gate && new Promise<void>(resolve => child.once("close", () => resolve())).then(async () => {
    await drainPhone();
    gate?.dispose();
  });
  void cleanup?.catch(() => console.error("primary_start_directory_cleanup_failed"));
  let identity: Awaited<ReturnType<typeof processIdentity>> = null;
  let birth: { pid: number; start: string; parent: number } | undefined;
  function childLifetime() {
    assert(child.pid, "ingress_child_pid_unavailable");
    const raw = readFileSync(`/proc/${child.pid}/stat`, "utf8"),
      fields = raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
    return { pid: child.pid, start: fields[19]!, parent: Number(fields[1]) };
  }
  function assertOwnedChild() {
    assert(
      birth && birth.parent === process.pid,
      "ingress_birth_unavailable_custody_retained",
    );
    assert.deepEqual(
      childLifetime(),
      birth,
      "ingress_process_changed_custody_retained",
    );
  }
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  let pendingStop: Promise<IngressTerminal> | undefined;
  function stopOwned() {
    return pendingStop ??= shutdown().finally(() => { pendingStop = undefined; });
  }
  async function shutdown() {
    try {
      let result: IngressTerminal;
      closing?.();
      try { gate?.closeMembers(); }
      finally { result = await terminateOwned(); }
      return result;
    } finally {
      // Never wait indefinitely for an unproved exit or release its gate.
      if (child.pid && !exited()) await drainPhone();
      if (!child.pid || exited()) await cleanup;
    }
  }
  async function terminateOwned() {
    if (exited()) return terminal;
    assertOwnedChild();
    if (!draining) phone?.closeMembers();
    child.kill("SIGTERM");
    const graceful = await Promise.race([
      terminal,
      delay(7000, null, { ref: false }),
    ]);
    if (graceful) return graceful;
    // A failed graceful stop never authorizes signalling a reused or foreign PID.
    assertOwnedChild();
    child.kill("SIGKILL");
    const killed = await Promise.race([
      terminal,
      delay(3000, null, { ref: false }),
    ]);
    assert(killed, "ingress_terminal_unavailable_custody_retained");
    return killed;
  }
  // A refused authority check must not start a second child.
  let members = false;
  let refused = false;
  const authority = async (check: Promise<unknown>) => {
    refused = true;
    await check;
    refused = false;
  };
  try {
    try {
      await once(child, "spawn");
      // Capture kernel parent/start-time synchronously before the first awaited
      // namespace observation; failure of that richer read cannot lose custody.
      birth = childLifetime();
      assert.equal(birth.parent, process.pid);
    } finally {
      if (files.length) await closeFiles();
    }
    identity = await processIdentity(child.pid!);
    assert(identity, "ingress_child_identity_unavailable_custody_retained");
    assert.equal(identity.hostStartTicks, birth.start);
    assertOwnedChild();
    await authority(lease.record("public-ingress-process", {
      identity,
      configurationSha256: hash(renderPublicIngress(p)),
      ...(entrance ? { hnsHostname: entrance.hnsHostname } : {}),
    }));
    if (shared && p.hnsRedirect) {
      const exit = new AbortController();
      void terminal.then(() => exit.abort(new Error("ingress_start_failed")));
      await confirmSharedRedirect(p, shared.peerCertSha256, exit.signal);
      assertOwnedChild();
      await verifySharedListeners(p, birth.pid);
      assertOwnedChild();
    } else {
      // A previous supervisor's ingress can still serve a valid HTTPS reply.
      // Check the listener of this child while it starts, before reporting ready.
      const ports = p.tls.kind !== "local-fixture-ca" ? [p.httpsPort, p.httpPort] : [p.httpsPort];
      const deadline = performance.now() + INGRESS_START_MS;
      for (;;) {
        assert(child.exitCode === null && child.signalCode === null, "ingress_start_failed");
        assertOwnedChild();
        if (await ownsIngressListeners(p, birth.pid, ports)) break;
        assert(performance.now() < deadline, "ingress_listener_not_owned");
        await delay(100);
      }
      assertOwnedChild();
      if (p.tls.kind === "hns-primary") {
        assert(shared && communityId && readback);
        await verifyPrimary(communityId, shared.peerCertSha256, readback);
      }
    }
    await authority(assertCurrent());
    await authority(lease.assertHeld());
    assert(
      child.exitCode === null && child.signalCode === null,
      "ingress_start_failed",
    );
    if (gate && ids) {
      const reason = await primaryAdmission(p, ids);
      await lease.assertHeld();
      assertOwnedChild();
      gate.challenge();
      if (!reason) {
        gate.release();
        phone?.openMembers();
        members = true;
      } else console.warn({ event: "hns_primary_closed", reason });
    }
  } catch (error) {
    // Start intent stays durable on every failure. Clean only the child whose
    // actual lifetime was observed; uncertainty is retained, never retried here.
    try {
      if (birth) await stopOwned();
      else {
        if (child.pid && !exited()) await drainPhone();
        assert(!child.pid || exited(), "ingress_identity_unavailable_custody_retained");
        await cleanup;
      }
    } catch (cleanup) {
      throw new IngressStartupFailure([error, cleanup], {
        pid: child.pid,
        terminal,
        stop: stopOwned,
      });
    }
    if (p.hnsRedirect && !refused && !(error instanceof HnsRedirectFault)) throw new HnsRedirectFault(error);
    throw error;
  }
  async function verifyPrimary(expected: string, peer: string, proof: PrimaryReadback) {
    assertOwnedChild();
    await verifySharedListeners(p, birth!.pid);
    const signal = AbortSignal.timeout(INGRESS_START_MS);
    if (proof.kind === "installation") {
      assert(proof.probe, "hns_primary_evidence_required");
      await inspectCommunityIngress(p, expected, true, signal, proof.probe, undefined, INGRESS_START_MS, peer);
    } else {
      assert(proof.kind === "client", "hns_primary_evidence_required");
      await confirmPrimary(p, expected, peer, signal);
    }
    await verifySharedListeners(p, birth!.pid);
    assertOwnedChild();
  }
  // A delivered approval can arrive while the same listener is answering
  // challenges. Recheck the live child and its authority before releasing it.
  let stopping = false, checking = false;
  let latest = readback, revision = 0, retryAt = 0, pause = 2000;
  async function refresh() {
    if (!gate || !ids || stopping || checking) return;
    checking = true;
    try {
      const reason = await primaryAdmission(p, ids);
      if (stopping || reason === "hns_primary_approval_unreadable") return;
      if (reason) {
        // Removing the marker stops new requests. Abort streams already
        // forwarded to the application before a later approval can reopen.
        if (members) {
          closing?.();
          phone?.closeMembers();
        }
        gate.closeMembers();
        members = false;
        retryAt = 0;
        pause = 2000;
      } else if (!members && latest && performance.now() >= retryAt) {
        const observed = revision;
        await checkPrimaryIngress(p);
        // Registration or an activation can finish without another Wizard
        // observation. Ask the owner for its current authenticated proof.
        const proof = currentProof ? await currentProof() : latest;
        await verifyPrimary(ids.communityId, shared!.peerCertSha256, proof);
        await assertCurrent();
        await lease.assertHeld();
        if (await primaryAdmission(p, ids)) return;
        if (stopping || revision !== observed) return;
        assertOwnedChild();
        gate.release();
        phone?.openMembers();
        members = true;
        retryAt = 0;
        pause = 2000;
      }
    } catch {
      // Keep verifying admission every second. Only the more expensive
      // attempt to open a closed listener needs to back off.
      retryAt = performance.now() + pause;
      pause = Math.min(30_000, pause * 2);
    } finally { checking = false; }
  }
  const watch = gate && setInterval(() => void refresh(), 1000);
  if (watch) void terminal.then(() => { stopping = true; clearInterval(watch); closing?.(); });
  const captured = identity;
  return {
    async recheckPrimary(expected: string, proof: PrimaryReadback) {
      assert(p.tls.kind === "hns-primary" && expected === communityId, "hns_primary_community_changed");
      const observed = ++revision;
      const current = await openSharedIngressFiles(p, renderPublicIngress(p));
      try {
        requireCanonicalTrust(p);
        await verifyPrimary(expected, current.peerCertSha256, proof);
        if (observed !== revision) return false;
        latest = proof;
        await refresh();
        return members;
      } finally {
        await Promise.all(current.files.map(file => file.close()));
      }
    },
    identity,
    terminal,
    exited,
    /** The start read the redirect back. Without it, Web2 alone was started. */
    /** Whether this running listener lets members in now. */
    membersOpen: () => members && !stopping && !exited(),
    servesRedirect: () => Boolean(p.hnsRedirect) && child.exitCode === null && child.signalCode === null,
    async stop() {
      // Cleanup reduces our own child's authority even if the operation lease
      // was lost. Captured process identity remains mandatory; no lease release.
      stopping = true;
      const result = await stopOwned();
      assert(
        captured && (await processIdentity(captured.hostPid)) === null,
        "ingress_still_present",
      );
      if (result.error) throw result.error;
      return result; // Terminal outcome is separate from proven process absence.
    },
  };
}

export interface CommunityIngressInstallationProbe
  extends Web2InstallationReadbackBinding {
  enrollmentId: Hex;
  configuration: Web2CommunityConfig;
  confirming?: boolean;
}

type PrimaryReadback = { kind: "client"; identity?: PrimaryIdentity } | { kind: "installation"; probe: CommunityIngressInstallationProbe };

/** Use the latest authenticated enrollment. The immutable original plan can
 * still carry installation authorization long after registration. */
export function primaryReadback(
  p: PublicIngress, communityId: string,
  evidence: Pick<Web2InstallationAuthorizationEvidence, "schema" | "enrollmentId" | "configurationSha256">
    | Pick<Web2EnrollmentEvidence, "schema" | "transactionHash" | "registrationBlockHash"> | undefined,
  probe?: CommunityIngressInstallationProbe,
): PrimaryReadback {
  assert(p.tls.kind === "hns-primary" && evidence, "hns_primary_evidence_required");
  if (evidence.schema === "pirate.linux-web2-enrollment-evidence/1") {
    bytes32(evidence.transactionHash);
    bytes32(evidence.registrationBlockHash);
    return { kind: "client" };
  }
  assert(evidence.schema === "pirate.linux-web2-installation-authorization/1" &&
    probe?.generation === 1 && probe.enrollmentId === bytes32(evidence.enrollmentId) &&
    probe.configuration.communityId === communityId && probe.configuration.app.origin === p.origin &&
    profileDigest(probe.configuration) === evidence.configurationSha256, "hns_primary_evidence_required");
  return { kind: "installation", probe };
}

/** A real application response over verified upstream TLS, not a readiness flag. */
class ApplicationBootPending extends Error {}
/** Distinct healthy catch-up response from GET /api/public/community on an
 * empty or lagging SQLite public posts index. */
class PublicIndexCatchingUp extends ApplicationBootPending {}

export interface CommunityIngressAttemptObservation {
  tlsEstablished: boolean;
  httpStatus: number | null;
  socketTimeoutObserved: boolean;
  emptyBootResponse?: boolean;
}

export function isTransientStaleSafeIngressError(error: unknown): boolean {
  return isStaleSafeError(error);
}

export interface CommunityIngressWaitObservation {
  schema: "pirate.community-ingress-wait-observation/1";
  attempts: number;
  elapsedMs: number;
  outcome: "ready" | "deadline_exceeded" | "waiting_network_confirmation" | "error";
  retryable: {
    connectionRefused: number;
    connectionReset: number;
    pipe: number;
    applicationBootPending: number;
    publicIndexCatchingUp: number;
    silentUpstream: number;
  };
  timing: {
    assertCurrentCalls: number;
    assertCurrentMs: number;
    probeMs: number;
    sleepMs: number;
    firstTlsMs: number | null;
    firstHttpMs: number | null;
  };
  last?: {
    class: "ready" | "connection_refused" | "connection_reset" | "pipe" | "application_boot_pending" | "public_index_catching_up" | "silent_upstream" | "safe_block_stale" | "nonretryable";
    errorName?: string;
    errorCode?: string;
    tlsEstablished: boolean;
    httpStatus: number | null;
    socketTimeoutObserved: boolean;
  };
}

export interface CommunityIngressWaitDiagnostic {
  observe?: (observation: CommunityIngressWaitObservation) => void;
  /** Test-only bounded wait override; production callers omit this and use
   * the exported constants directly. */
  waitBudget?: {
    startupWaitMs?: number;
    catchUpWaitMs?: number;
    probeTimeoutMs?: number;
    catchUpProbeTimeoutMs?: number;
    slowCheckMs?: number;
    silentChainLookMs?: number;
  };
}

export function ingressAttemptClass(error: unknown, attempt: CommunityIngressAttemptObservation) {
  const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
  if (code === "ECONNREFUSED") return "connection_refused" as const;
  if (code === "ECONNRESET") return "connection_reset" as const;
  if (code === "EPIPE") return "pipe" as const;
  if (attempt.socketTimeoutObserved && attempt.httpStatus === null) return "silent_upstream" as const;
  if (error instanceof PublicIndexCatchingUp) return "public_index_catching_up" as const;
  if (error instanceof ApplicationBootPending) return "application_boot_pending" as const;
  if (attempt.httpStatus === null && attempt.tlsEstablished) return "silent_upstream" as const;
  return error === undefined ? "ready" as const : "nonretryable" as const;
}

/** Base startup wait for an already-registered community container to finish
 * cold-start release verification and bind its verified TLS upstream. */
export const REGISTERED_INGRESS_WAIT_MS = 150_000;
/** Bounded ceiling for a registered community actively answering verified TLS
 * 503 {"error":"public_index_catching_up"} while catching up an empty/lagging
 * public posts index (observed ~75 s for 1.53M MegaETH blocks). Failed startup
 * without catch-up remains capped at REGISTERED_INGRESS_WAIT_MS (150 s). */
export const REGISTERED_INDEX_CATCHUP_WAIT_MS = 180_000;
export const REGISTERED_INDEX_CATCHUP_PROBE_TIMEOUT_MS = 15_000;
export const INSTALLATION_INGRESS_WAIT_MS = 210_000;
/** A host check normally takes a few seconds. On a stalled disk one can take
 * minutes, and the time beyond this does not count as application start time. */
const SLOW_HOST_CHECK_MS = 15_000;
/** Most time that slow checks can add to one wait. */
const SLOW_HOST_CHECK_MAX_MS = 300_000;
/** Per-request idle socket limit for /api/capabilities. Exceeds the managed
 * /health call timeout (15s) so a slow successful capability check is never
 * cut short by an overly aggressive client socket timeout. */
export const CAPABILITY_REQUEST_TIMEOUT_MS = 25_000;
/** Total bounded wait for /api/capabilities to report upload and publication
 * active after a container restart, allowing multiple slow or warming checks. */
export const PUBLISHING_CAPABILITY_PROBE_BUDGET_MS = 60_000;

/** While the application stays silent, look at the chain this often. */
const SILENT_CHAIN_LOOK_MS = 60_000;

/** The application does not start while the safe block is too old. The checks
 * before each question do not read the chain, so a long silence is looked into
 * here: if that was the reason, the end of the wait says so, and the callers
 * wait on. Any other answer changes nothing, because nothing is accepted
 * without the full check after the application's answer. */
export async function waitForCommunityIngress(
  ingress: PublicIngress,
  expectedCommunityId: string,
  /** Called with false before each question. With true it is the full check:
   * once the application answered, and during a long silence. */
  assertCurrent: (full: boolean) => Promise<unknown>,
  installation?: CommunityIngressInstallationProbe,
  diagnostic: CommunityIngressWaitDiagnostic = {},
) {
  const started = Date.now(), every = diagnostic.waitBudget?.silentChainLookMs ?? SILENT_CHAIN_LOOK_MS;
  let looked = started, stale: unknown;
  const look = async () => {
    try { await assertCurrent(true); }
    catch (error) { if (isTransientStaleSafeIngressError(error)) stale = error; }
    looked = Date.now();
  };
  let seen: CommunityIngressWaitObservation | undefined;
  try {
    return await waitForIngressAnswer(ingress, expectedCommunityId, async (answered) => {
      if (!answered && Date.now() - looked >= every) await look();
      await assertCurrent(answered);
    }, installation, { ...diagnostic, observe: (observation) => { seen = observation; } });
  } catch (error) {
    if (seen?.outcome !== "deadline_exceeded" || !(error instanceof Error) ||
        !["TimeoutError", "AbortError"].includes(error.name)) throw error;
    if (!stale) await look();
    if (!stale) throw error;
    seen.outcome = "waiting_network_confirmation";
    const waitedMs = Math.max(0, Date.now() - started);
    const { code } = stale as { code?: unknown };
    throw createStaleSafeWaitingError({ waitedMs, budgetMs: seen.elapsedMs,
      ...(typeof code === "string" ? { lastCode: code } : {}) });
  } finally {
    if (seen) diagnostic.observe?.(seen);
  }
}

/** Read-only startup wait. No create/start, journal replacement or TLS fallback.
 * Only a not-yet-listening connection, timeout or explicit503 can be retried. */
async function waitForIngressAnswer(
  ingress: PublicIngress,
  expectedCommunityId: string,
  assertCurrent: (answered: boolean) => Promise<unknown>,
  installation: CommunityIngressInstallationProbe | undefined,
  diagnostic: CommunityIngressWaitDiagnostic,
) {
  // The first installation must finish native initialization before it can
  // answer a fresh publisher challenge. Registered starts keep the 150 s base
  // ceiling for cold-start boot and startup failures and extend up to
  // REGISTERED_INDEX_CATCHUP_WAIT_MS only while upstream actively answers
  // verified 503 public_index_catching_up.
  const started = Date.now();
  const startupWaitMs =
    diagnostic.waitBudget?.startupWaitMs ??
    (installation ? INSTALLATION_INGRESS_WAIT_MS : REGISTERED_INGRESS_WAIT_MS);
  const catchUpWaitMs = installation
    ? startupWaitMs
    : Math.max(
        startupWaitMs,
        diagnostic.waitBudget?.catchUpWaitMs ?? REGISTERED_INDEX_CATCHUP_WAIT_MS,
      );
  const probeTimeoutMs = diagnostic.waitBudget?.probeTimeoutMs ?? 5_000;
  const catchUpProbeTimeoutMs =
    diagnostic.waitBudget?.catchUpProbeTimeoutMs ??
    REGISTERED_INDEX_CATCHUP_PROBE_TIMEOUT_MS;
  let seenIndexCatchUp = false;
  let nonCatchUpStartedAt: number | null = null;
  let nonCatchUpCreditMs = 0;
  const slowCheckMs = diagnostic.waitBudget?.slowCheckMs ?? SLOW_HOST_CHECK_MS;
  let slowChecksMs = 0;
  const creditMs = () => Math.min(slowChecksMs, SLOW_HOST_CHECK_MAX_MS);
  const effectiveDeadline = () => {
    const begun = started + creditMs();
    if (installation || !seenIndexCatchUp) return begun + startupWaitMs;
    const ceiling = begun + catchUpWaitMs;
    return nonCatchUpStartedAt === null
      ? ceiling
      : Math.min(ceiling, nonCatchUpStartedAt + startupWaitMs + creditMs() - nonCatchUpCreditMs);
  };
  const timeoutError = () =>
    new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const observation: CommunityIngressWaitObservation = {
    schema: "pirate.community-ingress-wait-observation/1",
    attempts: 0,
    elapsedMs: 0,
    outcome: "error",
    retryable: {
      connectionRefused: 0,
      connectionReset: 0,
      pipe: 0,
      applicationBootPending: 0,
      publicIndexCatchingUp: 0,
      silentUpstream: 0,
    },
    timing: {
      assertCurrentCalls: 0,
      assertCurrentMs: 0,
      probeMs: 0,
      sleepMs: 0,
      firstTlsMs: null,
      firstHttpMs: null,
    },
  };
  let finished = false;
  const finish = (outcome: CommunityIngressWaitObservation["outcome"]) => {
    if (finished) return;
    finished = true;
    observation.outcome = outcome;
    observation.elapsedMs = Math.max(0, Date.now() - started);
    diagnostic.observe?.(structuredClone(observation));
  };
  const checkCurrent = async (answered: boolean) => {
    const checkStarted = Date.now();
    observation.timing.assertCurrentCalls++;
    try {
      await assertCurrent(answered);
    } finally {
      const checkMs = Math.max(0, Date.now() - checkStarted);
      observation.timing.assertCurrentMs += checkMs;
      slowChecksMs += Math.max(0, checkMs - slowCheckMs);
    }
  };
  const recordProbeTiming = (
    probeStarted: number,
    attempt: CommunityIngressAttemptObservation,
  ) => {
    const probeEnded = Date.now();
    observation.timing.probeMs += Math.max(0, probeEnded - probeStarted);
    if (observation.timing.firstTlsMs === null && attempt.tlsEstablished) {
      observation.timing.firstTlsMs = Math.max(0, probeEnded - started);
    }
    if (observation.timing.firstHttpMs === null && attempt.httpStatus !== null) {
      observation.timing.firstHttpMs = Math.max(0, probeEnded - started);
    }
  };
  const remainingMs = () => effectiveDeadline() - Date.now();
  const failExpired = (): never => {
    if (observation.last?.class === "safe_block_stale") {
      finish("waiting_network_confirmation");
      throw createStaleSafeWaitingError({
        waitedMs: Math.max(0, Date.now() - started),
        budgetMs: Math.max(0, effectiveDeadline() - started),
        ...(observation.last.errorCode
          ? { lastCode: observation.last.errorCode }
          : {}),
      });
    }
    finish("deadline_exceeded");
    throw timeoutError();
  };
  const sleepBounded = async (maxDelayMs: number) => {
    const delayRemaining = remainingMs();
    if (delayRemaining <= 0) {
      failExpired();
    }
    const sleepStarted = Date.now();
    const timeoutSignal = AbortSignal.timeout(delayRemaining);
    try {
      await delay(Math.min(maxDelayMs, delayRemaining), undefined, {
        signal: timeoutSignal,
      });
    } catch (delayError) {
      observation.timing.sleepMs += Math.max(0, Date.now() - sleepStarted);
      if (timeoutSignal.aborted) {
        failExpired();
      }
      finish("deadline_exceeded");
      throw delayError;
    }
    observation.timing.sleepMs += Math.max(0, Date.now() - sleepStarted);
  };
  const staleSafeErrorCode = (error: unknown) =>
    error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  for (;;) {
    if (remainingMs() <= 0) {
      failExpired();
    }
    try {
      await checkCurrent(false);
    } catch (error) {
      if (!isTransientStaleSafeIngressError(error)) {
        finish(remainingMs() <= 0 ? "deadline_exceeded" : "error");
        throw error;
      }
      observation.last = {
        class: "safe_block_stale",
        errorName: error instanceof Error ? error.name : undefined,
        errorCode: staleSafeErrorCode(error),
        tlsEstablished: false,
        httpStatus: null,
        socketTimeoutObserved: false,
      };
      await sleepBounded(250);
      continue;
    }
    const attemptRemaining = remainingMs();
    if (attemptRemaining <= 0) {
      finish("deadline_exceeded");
      throw timeoutError();
    }
    const attemptSignal = AbortSignal.timeout(attemptRemaining);
    const attempt: CommunityIngressAttemptObservation = { tlsEstablished: false, httpStatus: null, socketTimeoutObserved: false };
    observation.attempts++;
    const probeStarted = Date.now();
    try {
      await inspectCommunityIngress(
        ingress,
        expectedCommunityId,
        false,
        attemptSignal,
        installation,
        attempt,
        !installation && seenIndexCatchUp ? catchUpProbeTimeoutMs : probeTimeoutMs,
      );
    } catch (error) {
      recordProbeTiming(probeStarted, attempt);
      const cls = ingressAttemptClass(error, attempt);
      if (cls === "connection_refused") observation.retryable.connectionRefused++;
      else if (cls === "connection_reset") observation.retryable.connectionReset++;
      else if (cls === "pipe") observation.retryable.pipe++;
      else if (cls === "public_index_catching_up") {
        observation.retryable.publicIndexCatchingUp++;
        seenIndexCatchUp = true;
        nonCatchUpStartedAt = null;
      } else if (cls === "application_boot_pending") observation.retryable.applicationBootPending++;
      else if (cls === "silent_upstream") observation.retryable.silentUpstream++;
      if (seenIndexCatchUp && cls !== "public_index_catching_up" && nonCatchUpStartedAt === null) {
        nonCatchUpStartedAt = Date.now();
        nonCatchUpCreditMs = creditMs();
      }
      observation.last = {
        class: cls,
        errorName: error instanceof Error ? error.name : undefined,
        errorCode: error instanceof Error && "code" in error ? String(error.code) : undefined,
        tlsEstablished: attempt.tlsEstablished,
        httpStatus: attempt.httpStatus,
        socketTimeoutObserved: attempt.socketTimeoutObserved,
      };
      const notListening = error instanceof Error && "code" in error &&
        ["ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(String(error.code));
      if (!(error instanceof ApplicationBootPending) && !notListening) {
        finish(attemptSignal.aborted || remainingMs() <= 0 ? "deadline_exceeded" : "error");
        throw error;
      }
      await sleepBounded(250);
      continue;
    }
    recordProbeTiming(probeStarted, attempt);
    observation.last = { class: "ready", tlsEstablished: attempt.tlsEstablished, httpStatus: attempt.httpStatus, socketTimeoutObserved: attempt.socketTimeoutObserved };
    try {
      await checkCurrent(true);
    } catch (error) {
      if (!isTransientStaleSafeIngressError(error)) {
        finish(remainingMs() <= 0 ? "deadline_exceeded" : "error");
        throw error;
      }
      observation.last = {
        class: "safe_block_stale",
        errorName: error instanceof Error ? error.name : undefined,
        errorCode: staleSafeErrorCode(error),
        tlsEstablished: attempt.tlsEstablished,
        httpStatus: attempt.httpStatus,
        socketTimeoutObserved: attempt.socketTimeoutObserved,
      };
      await sleepBounded(250);
      continue;
    }
    if (remainingMs() <= 0) {
      finish("deadline_exceeded");
      throw timeoutError();
    }
    finish("ready");
    return observation;
  }
}

/** Longest pause for a new public address to answer after its first start. */
export const FIRST_PUBLIC_ADDRESS_WAIT_MS = 20_000;

/** On a first start the certificate can arrive just after the listener. Repeat
 * the same strict public probe until it passes or the budget ends. The result
 * is only a hint: the caller's own observation still decides the state. An
 * answer from the application itself is final and is not retried. */
export async function waitForFirstPublicAddress(
  ingress: PublicIngress,
  expectedCommunityId: string,
  installation?: CommunityIngressInstallationProbe,
  budgetMs = FIRST_PUBLIC_ADDRESS_WAIT_MS,
): Promise<boolean> {
  const deadline = performance.now() + budgetMs,
    signal = AbortSignal.timeout(budgetMs);
  for (;;) {
    const attempt: CommunityIngressAttemptObservation = {
      tlsEstablished: false, httpStatus: null, socketTimeoutObserved: false,
    };
    try {
      await inspectCommunityIngress(ingress, expectedCommunityId, true, signal, installation, attempt);
      return true;
    } catch {
      if (attempt.httpStatus !== null && attempt.httpStatus < 500) return false;
    }
    const remaining = deadline - performance.now();
    if (signal.aborted || remaining <= 0) return false;
    await delay(Math.min(250, remaining));
  }
}

/** The application sends this answer only once it has the whole list, and
 * `communityId` comes first in it. */
const COMMUNITY_ANSWER_START = /^\{"communityId":"(0x[0-9a-fA-F]{64})"[,}]/;

export async function inspectCommunityIngress(
  ingress: PublicIngress,
  expectedCommunityId: string,
  throughIngress = false,
  signal?: AbortSignal,
  installation?: CommunityIngressInstallationProbe,
  attemptObservation?: CommunityIngressAttemptObservation,
  requestTimeoutMs = 5000,
  primaryPeer?: string,
) {
  if (attemptObservation) {
    attemptObservation.tlsEstablished = false;
    attemptObservation.httpStatus = null;
    attemptObservation.socketTimeoutObserved = false;
    attemptObservation.emptyBootResponse = false;
  }
  if (throughIngress) requireCanonicalTrust(ingress);
  if (primaryPeer !== undefined)
    assert(throughIngress && ingress.tls.kind === "hns-primary" && installation, "hns_primary_evidence_required");
  const bytes = throughIngress
    ? ingress.tls.kind === "local-fixture-ca"
      ? await readFile(
          join(
            ingress.dataDirectory,
            "pki",
            "authorities",
            "local",
            "root.crt",
          ),
        )
      : await primaryCa(ingress)
    : await readFile(ingress.upstreamCaFile);
  const url = new URL(ingress.upstream),
    nonce = installation
      ? (`0x${randomBytes(32).toString("hex")}` as Hex)
      : null,
    path = installation && nonce
      ? `/.well-known/pirate-community.json?enrollmentId=${installation.enrollmentId}&communityId=${installation.configuration.communityId}&installationId=${installation.configuration.installationId}&nonce=${nonce}`
      : "/api/public/community";
  return await new Promise<void>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        ...(primaryPeer !== undefined ? { agent: false as const } : {}),
        port: throughIngress ? ingress.httpsPort : Number(url.port),
        servername: throughIngress
          ? new URL(ingress.origin).hostname
          : ingress.upstreamServerName,
        ca: bytes,
        method: "GET",
        path,
        headers: {
          Host: new URL(ingress.origin).host,
          ...(installation?.generation === 1 && installation.confirming
            ? { "X-Pirate-Setup-Revision": hashJson(installation.configuration),
                ...(!throughIngress ? { "X-Pirate-Setup-Peer": "loopback" } : {}) } : {}),
        },
        timeout: requestTimeoutMs,
        signal,
      },
      (res) => {
        if (primaryPeer !== undefined) {
          // The opened leaf already passed the SAN and SPKI checks. Bind this
          // exact challenge to its DER bytes as well as canonical TLS trust.
          const socket = res.socket as TLSSocket;
          const cert = socket.getPeerX509Certificate();
          if (!socket.authorized || socket.getProtocol() !== "TLSv1.3" || !cert ||
              hash(cert.raw) !== primaryPeer || res.statusCode !== 200 || res.headers.location !== undefined) {
            req.destroy(new Error("hns_primary_readback_failed"));
            return;
          }
        }
        if (attemptObservation) {
          attemptObservation.tlsEstablished = true;
          attemptObservation.httpStatus = res.statusCode ?? null;
        }
        let body = "";
        res.on("data", (chunk) => {
          body += String(chunk);
          // The list after the identity grows with every song, so do not wait for it.
          const answered = !installation && res.statusCode === 200 && COMMUNITY_ANSWER_START.exec(body);
          if (answered) {
            if (answered[1] === expectedCommunityId) resolve();
            else reject(new assert.AssertionError({ message: "actual_application_community_changed" }));
            req.destroy();
            return;
          }
          if (body.length > 65536)
            req.destroy(new Error("application_readback_limit"));
        });
        res.once("error", reject);
        res.once("end", () => {
          void (async () => {
            let confirming = false;
            if (res.statusCode === 503 && installation?.generation === 1 && installation.confirming) {
              try {
                const parsed = object(JSON.parse(body));
                exact(parsed, ["error", "proof"]);
                confirming = parsed.error === "community_registration_confirming";
              } catch { /* Treat any other 503 as still booting. */ }
            }
            if (res.statusCode === 503 && !confirming) {
              // The startup gateway sends an empty 503. An application refusal
              // or an invalid confirming proof must never earn a final retry.
              if (attemptObservation) attemptObservation.emptyBootResponse = body === "";
              if (!installation) {
                try {
                  const parsed = JSON.parse(body) as unknown;
                  if (
                    parsed &&
                    typeof parsed === "object" &&
                    !Array.isArray(parsed) &&
                    Object.keys(parsed).length === 1 &&
                    (parsed as { error?: unknown }).error === "public_index_catching_up"
                  ) {
                    throw new PublicIndexCatchingUp("public_index_catching_up");
                  }
                } catch (err) {
                  if (err instanceof PublicIndexCatchingUp) throw err;
                }
              }
              throw new ApplicationBootPending("application_boot_pending");
            }
            assert(confirming || res.statusCode === 200, "application_readback_unavailable");
            const actual: unknown = JSON.parse(body);
            if (!installation) {
              assert(
                actual &&
                  typeof actual === "object" &&
                  "communityId" in actual &&
                  actual.communityId === expectedCommunityId,
                "actual_application_community_changed",
              );
              return;
            }
            const row = object(actual);
            if (!confirming) {
              exact(row, ["schema", "configuration", "proof"]);
              assert(
                row.schema === "pirate.web2-installation-readback-response/1" &&
                  canonical(row.configuration) === canonical(installation.configuration),
                "actual_application_community_changed",
              );
            }
            const proof = parseInstallationReadbackProof(row.proof),
              { schema: _schema, signature, ...message } = proof;
            assert(
              proof.enrollmentId === installation.enrollmentId &&
                proof.communityId === expectedCommunityId &&
                proof.installationId ===
                  installation.configuration.installationId &&
                proof.nonce === nonce &&
                proof.generation === installation.generation &&
                proof.planId === installation.planId &&
                proof.durableScope === installation.durableScope &&
                proof.releaseArtifactDigest ===
                  installation.releaseArtifactDigest &&
                proof.releaseSourceDigest ===
                  installation.releaseSourceDigest &&
                proof.targetDigest === installation.targetDigest &&
                proof.hostFingerprint === installation.hostFingerprint &&
                proof.originHash ===
                  hashText(installation.configuration.app.origin) &&
                proof.configurationDigest ===
                  hashText(canonical(installation.configuration)) &&
                proof.publisher === installation.configuration.publisher,
              "actual_application_installation_changed",
            );
            const recovered = await recoverTypedDataAddress({
              ...installationReadbackTypedData(
                installation.configuration,
                message,
                confirming,
              ),
              signature,
            });
            assert(
              recovered.toLowerCase() ===
                installation.configuration.publisher,
              "actual_application_installation_changed",
            );
          })().then(resolve, reject);
        });
      },
    );
    if (attemptObservation) {
      req.once("socket", (socket) => {
        const tlsSocket = socket as typeof socket & {
          encrypted?: boolean;
          authorized?: boolean;
        };
        if (tlsSocket.encrypted && tlsSocket.authorized && !socket.connecting) {
          attemptObservation.tlsEstablished = true;
          return;
        }
        const onSecureConnect = () => {
          attemptObservation.tlsEstablished = true;
        };
        socket.once("secureConnect", onSecureConnect);
        req.once("close", () => {
          socket.removeListener("secureConnect", onSecureConnect);
        });
      });
    }
    req.once("error", reject);
    req.once("timeout", () => {
      if (attemptObservation) attemptObservation.socketTimeoutObserved = true;
      req.destroy(new ApplicationBootPending("application_readback_timeout"));
    });
    req.end();
  });
}

// Expected values come exclusively from the verified installation and activation.
export interface ActivationReadback {
  attachment: string;
  draftDigest: Hex;
  activationTransactionHash: Hex | null;
  configurationSha256: Hex;
  study: boolean;
  karaoke: boolean;
  dance: boolean;
}

export interface CommunityCapabilitiesObservation {
  /** A signed first activation is running while public effects are still held. */
  confirming?: true;
  upload: boolean;
  publication: boolean;
  study?: boolean;
  studyRuntime?: string;
  learningServiceMode?: string;
  dance?: unknown;
}

export interface CommunityHealthObservation {
  schema: "pirate.community-application/1";
  danceOwnerContextExpiresAt?: number;
}

/** Read-only probe of /api/capabilities through the configured local HTTPS
 * ingress (loopback, Host/SNI/TLS validated for ingress.origin). It always
 * names itself as the setup's question, so that nothing the site keeps for its
 * pages answers it: what it says decides about an activation. Only a
 * matching first-setup challenge may return a confirming 503. A ready
 * response requires HTTP 200 and boolean upload and publication flags. TLS/socket errors propagate natively;
 * invalid JSON or schema mismatches throw web2_publishing_capabilities_invalid. */
export async function inspectCommunityCapabilities(
  ingress: PublicIngress,
  signal?: AbortSignal,
  requestTimeoutMs = CAPABILITY_REQUEST_TIMEOUT_MS,
  activation?: ActivationReadback,
): Promise<CommunityCapabilitiesObservation> {
  requireCanonicalTrust(ingress);
  const nonce = randomBytes(32).toString("hex");
  const bytes =
    ingress.tls.kind === "local-fixture-ca"
      ? await readFile(
          join(
            ingress.dataDirectory,
            "pki",
            "authorities",
            "local",
            "root.crt",
          ),
        )
      : await primaryCa(ingress);
  const origin = new URL(ingress.origin);
  return await new Promise<CommunityCapabilitiesObservation>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: ingress.httpsPort,
        servername: origin.hostname,
        ca: bytes,
        method: "GET",
        path: "/api/capabilities",
        headers: {
          Host: origin.host,
          "X-Pirate-Setup-Nonce": nonce,
          ...(activation ? { "X-Pirate-Setup-Attachment": activation.attachment } : {}),
        },
        timeout: requestTimeoutMs,
        signal,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += String(chunk);
          // The answer names every song that has Dance off.
          if (body.length > 16 * 1024 ** 2)
            req.destroy(new Error("application_readback_limit"));
        });
        res.once("error", reject);
        res.once("end", () => {
          void (async () => {
            if (res.statusCode === 503 && activation) {
              const proof = hashJson({ ...activation, nonce });
              try {
                if (canonical(JSON.parse(body)) === canonical({ error: "community_registration_confirming", proof }))
                  return { upload: false, publication: false, confirming: true as const };
              } catch { /* The ordinary boot-pending budget still applies. */ }
            }
            if (res.statusCode === 502 || res.statusCode === 503)
              throw new ApplicationBootPending("application_boot_pending");
            if (res.statusCode !== 200)
              throw new CommunityError("web2_publishing_capabilities_inactive", 503);
            let parsed: unknown;
            try {
              parsed = JSON.parse(body);
            } catch {
              throw new CommunityError("web2_publishing_capabilities_invalid", 502);
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
              throw new CommunityError("web2_publishing_capabilities_invalid", 502);
            const record = parsed as Record<string, unknown>;
            if (
              record.schema !== "pirate.community-capabilities/1" ||
              typeof record.upload !== "boolean" ||
              typeof record.publication !== "boolean"
            ) {
              throw new CommunityError("web2_publishing_capabilities_invalid", 502);
            }
            return {
              upload: record.upload,
              publication: record.publication,
              ...(typeof record.study === "boolean" ? { study: record.study } : {}),
              ...(typeof record.studyRuntime === "string"
                ? { studyRuntime: record.studyRuntime }
                : {}),
              ...(typeof record.learningServiceMode === "string"
                ? { learningServiceMode: record.learningServiceMode }
                : {}),
              ...(record.dance !== undefined ? { dance: record.dance } : {}),
            };
          })().then(resolve, reject);
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () => {
      req.destroy(new ApplicationBootPending("application_readback_timeout"));
    });
    req.end();
  });
}

/** Read-only probe of /health over the configured local HTTPS ingress. */
export async function inspectCommunityHealth(
  ingress: PublicIngress,
  signal?: AbortSignal,
  requestTimeoutMs = CAPABILITY_REQUEST_TIMEOUT_MS,
): Promise<CommunityHealthObservation> {
  requireCanonicalTrust(ingress);
  const bytes =
    ingress.tls.kind === "local-fixture-ca"
      ? await readFile(
          join(
            ingress.dataDirectory,
            "pki",
            "authorities",
            "local",
            "root.crt",
          ),
        )
      : await primaryCa(ingress);
  const origin = new URL(ingress.origin);
  return await new Promise<CommunityHealthObservation>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: ingress.httpsPort,
        servername: origin.hostname,
        ca: bytes,
        method: "GET",
        path: "/health",
        headers: { Host: origin.host },
        timeout: requestTimeoutMs,
        signal,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += String(chunk);
          if (body.length > 65536)
            req.destroy(new Error("application_readback_limit"));
        });
        res.once("error", reject);
        res.once("end", () => {
          void (async () => {
            if (res.statusCode === 502 || res.statusCode === 503)
              throw new ApplicationBootPending("application_boot_pending");
            if (res.statusCode !== 200)
              throw new CommunityError("web2_private_practice_health_unavailable", 503);
            let parsed: unknown;
            try {
              parsed = JSON.parse(body);
            } catch {
              throw new CommunityError("web2_private_practice_health_invalid", 502);
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
              throw new CommunityError("web2_private_practice_health_invalid", 502);
            const record = parsed as Record<string, unknown>;
            if (record.schema !== "pirate.community-application/1") {
              throw new CommunityError("web2_private_practice_health_invalid", 502);
            }
            return {
              schema: "pirate.community-application/1" as const,
              ...(typeof record.danceOwnerContextExpiresAt === "number"
                ? { danceOwnerContextExpiresAt: record.danceOwnerContextExpiresAt }
                : {}),
            };
          })().then(resolve, reject);
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () => {
      req.destroy(new ApplicationBootPending("application_readback_timeout"));
    });
    req.end();
  });
}

/** The time a capability wait has left. As in waitForCommunityIngress, the slow
 * part of a host check does not count, up to the same maximum. */
function capabilityWait(budgetMs: number, assertCurrent: () => Promise<unknown>, slowCheckMs: number) {
  const started = Date.now();
  let slowChecksMs = 0;
  return {
    remainingMs: () => started + budgetMs + Math.min(slowChecksMs, SLOW_HOST_CHECK_MAX_MS) - Date.now(),
    async check() {
      const began = Date.now();
      await assertCurrent();
      slowChecksMs += Math.max(0, Date.now() - began - slowCheckMs);
    },
  };
}

/** Verify /api/capabilities and /health after a private-practice rev-2 restart. */
export async function waitForPrivatePracticeCapabilities(
  ingress: PublicIngress,
  assertCurrent: () => Promise<unknown>,
  expected: {
    study: boolean;
    karaoke: boolean;
    dance: boolean;
    danceOwnerContextExpiresAtSeconds?: number;
    activation?: ActivationReadback;
  },
  budgetMs = PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
  requestTimeoutMs = CAPABILITY_REQUEST_TIMEOUT_MS,
  slowCheckMs = SLOW_HOST_CHECK_MS,
): Promise<{
  capabilities: CommunityCapabilitiesObservation;
  health: CommunityHealthObservation;
}> {
  const wait = capabilityWait(budgetMs, assertCurrent, slowCheckMs);
  for (;;) {
    if (wait.remainingMs() <= 0)
      throw new CommunityError("web2_private_practice_capabilities_inactive", 503);
    await wait.check();
    const remainingMs = Math.ceil(wait.remainingMs());
    if (remainingMs <= 0)
      throw new CommunityError("web2_private_practice_capabilities_inactive", 503);
    const signal = AbortSignal.timeout(remainingMs);
    try {
      const capabilities = await inspectCommunityCapabilities(
        ingress,
        signal,
        Math.min(requestTimeoutMs, remainingMs),
        expected.activation,
      );
      const activitiesReady = capabilities.confirming === true || (
        capabilities.upload === true &&
        capabilities.publication === true &&
        (!expected.study ||
          (capabilities.study === true &&
            capabilities.studyRuntime === "private-v5")) &&
        (!expected.karaoke || capabilities.learningServiceMode === "internal"));
      if (activitiesReady) {
        const health = await inspectCommunityHealth(
          ingress,
          signal,
          Math.min(requestTimeoutMs, Math.max(1, wait.remainingMs())),
        );
        const healthReady =
          (!expected.dance ||
            expected.danceOwnerContextExpiresAtSeconds === undefined ||
            health.danceOwnerContextExpiresAt ===
              expected.danceOwnerContextExpiresAtSeconds);
        if (healthReady) {
          await assertCurrent();
          return { capabilities, health };
        }
      }
      try {
        await delay(250, undefined, { signal });
      } catch {
        throw new CommunityError(
          "web2_private_practice_capabilities_inactive",
          503,
        );
      }
    } catch (error) {
      if (error instanceof CommunityError) throw error;
      const notListening =
        error instanceof Error &&
        "code" in error &&
        ["ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(String(error.code));
      if (!(error instanceof ApplicationBootPending) && !notListening) {
        if (signal.aborted)
          throw new CommunityError(
            "web2_private_practice_capabilities_inactive",
            503,
          );
        throw error;
      }
      try {
        await delay(250, undefined, { signal });
      } catch {
        throw new CommunityError(
          "web2_private_practice_capabilities_inactive",
          503,
        );
      }
    }
  }
}

/** Verify /api/capabilities over the configured loopback HTTPS ingress until
 * HTTP 200 returns upload === true && publication === true, or fail closed.
 * Retries transient connection errors, 502/503, per-request timeouts, and valid
 * HTTP 200 responses with false booleans while dependencies warm; fails
 * immediately on TLS errors or invalid capability schemas. */
export async function waitForPublishingCapabilities(
  ingress: PublicIngress,
  assertCurrent: () => Promise<unknown>,
  budgetMs = PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
  requestTimeoutMs = CAPABILITY_REQUEST_TIMEOUT_MS,
  activation?: ActivationReadback,
  slowCheckMs = SLOW_HOST_CHECK_MS,
): Promise<CommunityCapabilitiesObservation> {
  const wait = capabilityWait(budgetMs, assertCurrent, slowCheckMs);
  for (;;) {
    if (wait.remainingMs() <= 0)
      throw new CommunityError("web2_publishing_capabilities_inactive", 503);
    await wait.check();
    const remainingMs = Math.ceil(wait.remainingMs());
    if (remainingMs <= 0)
      throw new CommunityError("web2_publishing_capabilities_inactive", 503);
    const signal = AbortSignal.timeout(remainingMs);
    try {
      const capabilities = await inspectCommunityCapabilities(
        ingress,
        signal,
        Math.min(requestTimeoutMs, remainingMs),
        activation,
      );
      if (capabilities.confirming || (capabilities.upload === true && capabilities.publication === true)) {
        await assertCurrent();
        return capabilities;
      }
      // Valid HTTP 200 with false booleans can happen while dependencies warm.
      try {
        await delay(250, undefined, { signal });
      } catch {
        throw new CommunityError("web2_publishing_capabilities_inactive", 503);
      }
    } catch (error) {
      if (error instanceof CommunityError) throw error;
      const notListening =
        error instanceof Error &&
        "code" in error &&
        ["ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(String(error.code));
      if (!(error instanceof ApplicationBootPending) && !notListening) {
        if (signal.aborted)
          throw new CommunityError("web2_publishing_capabilities_inactive", 503);
        throw error;
      }
      try {
        await delay(250, undefined, { signal });
      } catch {
        throw new CommunityError("web2_publishing_capabilities_inactive", 503);
      }
    }
  }
}
