import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { constants, readFileSync } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request } from "node:https";
import { dirname, isAbsolute, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import type { Hex } from "viem";
import { bytes32, exact, object } from "../../packages/community/common.ts";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import {
  hash,
  installationReference,
  privateDirectory,
  privateFile,
  processIdentity,
  rawDigest,
  syncDirectory,
  type OperationLease,
} from "./backend-state.ts";

export interface HnsRedirectEntrance {
  schema: "pirate.hns-redirect-entrance/1";
  installationId: string;
  communityId: Hex;
  canonicalOrigin: string;
  hnsHostname: string;
  tlsCertFile: string;
  tlsKeyFile: string;
  tlsCertSha256: string;
  allowedSpkiSha256: readonly string[];
  executable: string;
  executableSha256: string;
  configurationFile: string;
  dataDirectory: string;
  httpsPort: number;
  bindAddress?: "127.0.0.1" | "::1";
}

type EntranceTerminal = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};

/** Custody for cleanup if startup fails after spawn; never authorizes retry. */
export class HnsEntranceStartupFailure extends AggregateError {
  readonly custody: {
    pid: number | undefined;
    terminal: Promise<EntranceTerminal>;
    stop(): Promise<EntranceTerminal>;
  };
  constructor(
    errors: unknown[],
    custody: HnsEntranceStartupFailure["custody"],
  ) {
    super(errors, "hns_entrance_start_failed_custody_retained");
    this.custody = custody;
  }
}

export interface VerifyHnsRedirectEntranceOptions {
  connectHost?: string;
  connectPort?: number;
  destinationTransport?: (request: Request) => Promise<Response>;
  destinationCa?: Buffer | string;
  destinationConnectHost?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HnsRedirectEntranceVerification {
  schema: "pirate.hns-redirect-entrance-verification/1";
  installationId: string;
  communityId: Hex;
  hnsHostname: string;
  canonicalOrigin: string;
  tlsProtocol: "TLSv1.3";
  peerSpkiSha256: string;
  peerCertSha256: string;
  redirectStatus: 302;
  redirectLocation: string;
  cacheControl: string;
  negativeControls: {
    wrongSpkiRefused: true;
    wrongSniRefused: true;
    wrongHostRefused: true;
    strippedInputsRefusedEcho: true;
  };
  destination: {
    schema: "pirate.community-client-config/1";
    communityId: Hex;
    canonicalOrigin: string;
  };
}

const MAX_TLS_FILE_BYTES = 65536;
const MAX_RESPONSE_BYTES = 65536;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function canonicalAbsolutePath(value: unknown): string {
  assert(
    typeof value === "string" &&
      isAbsolute(value) &&
      normalize(value) === value &&
      value !== "/" &&
      !/[\x00-\x1f\x7f]/.test(value),
    "canonical_hns_entrance_path_required",
  );
  return value;
}

function sha256Pin(value: unknown): string {
  assert(
    typeof value === "string" && rawDigest(value),
    "explicit_hns_entrance_pin_required",
  );
  return value;
}

export function validateHnsHostname(value: unknown): string {
  assert(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= 253 &&
      !value.endsWith(".") &&
      !value.startsWith("."),
    "invalid_hns_hostname",
  );
  const labels = value.split(".");
  assert(
    labels.length === 2 &&
      labels.every((label) => LABEL_PATTERN.test(label)) &&
      /[a-z]/.test(labels[1]!),
    "invalid_hns_hostname",
  );
  return value;
}

export function extractDnsSans(cert: X509Certificate): string[] {
  if (!cert.subjectAltName) return [];
  return cert.subjectAltName
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("DNS:"))
    .map((entry) => entry.slice(4).toLowerCase());
}

export function spkiSha256OfCertificate(cert: X509Certificate): string {
  const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
  return hash(spkiDer);
}

export type HnsRedirectTls = Pick<HnsRedirectEntrance,
  "hnsHostname" | "tlsCertFile" | "tlsKeyFile" | "tlsCertSha256" | "allowedSpkiSha256"
>;

export function hnsRedirectTlsFrom(value: unknown, canonicalOrigin: string): HnsRedirectTls {
  return parseEntranceTls(value, { canonicalOrigin });
}

export function hnsEntranceTlsFrom(value: unknown): HnsRedirectTls {
  return parseEntranceTls(value);
}

function parseEntranceTls(value: unknown, redirect?: { canonicalOrigin: string }): HnsRedirectTls {
  const row = object(value);
  exact(row, ["hnsHostname", "tlsCertFile", "tlsKeyFile", "tlsCertSha256", "allowedSpkiSha256"]);
  const hnsHostname = validateHnsHostname(row.hnsHostname);
  if (redirect) assert(
    hnsHostname !== new URL(redirect.canonicalOrigin).hostname.toLowerCase(),
    "hns_redirect_loop_refused",
  );
  assert(
    Array.isArray(row.allowedSpkiSha256) &&
      row.allowedSpkiSha256.length >= 1 &&
      row.allowedSpkiSha256.length <= 2,
    "hns_allowed_spki_pins_required",
  );
  const allowedSpkiSha256 = Array.from(row.allowedSpkiSha256, sha256Pin);
  assert(
    new Set(allowedSpkiSha256).size === allowedSpkiSha256.length,
    "duplicate_hns_spki_pin",
  );
  const tlsCertFile = canonicalAbsolutePath(row.tlsCertFile);
  const tlsKeyFile = canonicalAbsolutePath(row.tlsKeyFile);
  assert(tlsCertFile !== tlsKeyFile, "distinct_hns_entrance_paths_required");
  return { hnsHostname, tlsCertFile, tlsKeyFile, tlsCertSha256: sha256Pin(row.tlsCertSha256), allowedSpkiSha256 };
}

export function hnsRedirectEntranceFrom(value: unknown): HnsRedirectEntrance {
  const row = object(structuredClone(value));
  const hasBind = Object.hasOwn(row, "bindAddress");
  const expectedKeys = [
    "schema",
    "installationId",
    "communityId",
    "canonicalOrigin",
    "hnsHostname",
    "tlsCertFile",
    "tlsKeyFile",
    "tlsCertSha256",
    "allowedSpkiSha256",
    "executable",
    "executableSha256",
    "configurationFile",
    "dataDirectory",
    "httpsPort",
    ...(hasBind ? ["bindAddress"] : []),
  ];
  exact(row, expectedKeys);
  assert(
    row.schema === "pirate.hns-redirect-entrance/1",
    "unknown_hns_entrance_schema",
  );
  assert(
    typeof row.installationId === "string" &&
      installationReference(row.installationId),
    "invalid_hns_installation_id",
  );
  const installationId = row.installationId;
  const communityId = bytes32(row.communityId);
  const canonicalOrigin = httpsOrigin(row.canonicalOrigin);
  const tls = hnsRedirectTlsFrom({
    hnsHostname: row.hnsHostname,
    tlsCertFile: row.tlsCertFile,
    tlsKeyFile: row.tlsKeyFile,
    tlsCertSha256: row.tlsCertSha256,
    allowedSpkiSha256: row.allowedSpkiSha256,
  }, canonicalOrigin);
  assert(
    typeof row.httpsPort === "number" &&
      Number.isSafeInteger(row.httpsPort) &&
      row.httpsPort > 0 &&
      row.httpsPort <= 65535,
    "invalid_hns_https_port",
  );
  const executable = canonicalAbsolutePath(row.executable);
  const configurationFile = canonicalAbsolutePath(row.configurationFile);
  const dataDirectory = canonicalAbsolutePath(row.dataDirectory);
  assert(
    configurationFile !== tls.tlsKeyFile &&
      configurationFile !== tls.tlsCertFile,
    "distinct_hns_entrance_paths_required",
  );
  let bindAddress: HnsRedirectEntrance["bindAddress"];
  if (hasBind) {
    assert(
      row.bindAddress === "127.0.0.1" || row.bindAddress === "::1",
      "invalid_hns_bind_address",
    );
    bindAddress = row.bindAddress;
  }
  return {
    schema: row.schema,
    installationId,
    communityId,
    canonicalOrigin,
    ...tls,
    executable,
    executableSha256: sha256Pin(row.executableSha256),
    configurationFile,
    dataDirectory,
    httpsPort: row.httpsPort,
    ...(bindAddress ? { bindAddress } : {}),
  };
}

function siteAddress(p: HnsRedirectEntrance): string {
  return p.httpsPort === 443
    ? `https://${p.hnsHostname}`
    : `https://${p.hnsHostname}:${p.httpsPort}`;
}

export function renderHnsRedirectEntrance(value: unknown): string {
  const p = hnsRedirectEntranceFrom(value);
  const q = JSON.stringify;
  const bindLine = p.bindAddress ? `  default_bind ${p.bindAddress}\n` : "";
  return `{
  admin off
  persist_config off
  auto_https off
${bindLine}  skip_install_trust
  grace_period 5s
  https_port ${p.httpsPort}
  storage file_system ${q(p.dataDirectory)}
  servers {
    strict_sni_host on
  }
}
${q(siteAddress(p))} {
  tls ${q(p.tlsCertFile)} ${q(p.tlsKeyFile)} {
    protocols tls1.3
  }
  header {
    Cache-Control "no-store"
    -Set-Cookie
  }
  redir ${q(`${p.canonicalOrigin}/`)} 302
}
`;
}

export async function openRegularNoSymlinkFile(
  filePath: string,
  maxBytes: number,
  errorCode: string,
) {
  assert.equal(await realpath(filePath), filePath, errorCode);
  const before = await lstat(filePath);
  assert(before.isFile() && before.nlink === 1, errorCode);
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const actual = await handle.stat();
    assert(
      actual.dev === before.dev &&
        actual.ino === before.ino &&
        actual.isFile() &&
        actual.nlink === 1 &&
        actual.size > 0 &&
        actual.size <= maxBytes,
      errorCode,
    );
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function verifyHnsEntranceTlsFiles(value: unknown) {
  const p = hnsRedirectEntranceFrom(value);
  await privateDirectory(dirname(p.tlsKeyFile));
  const keyHandle = await privateFile(p.tlsKeyFile, MAX_TLS_FILE_BYTES);
  try {
    const keyStat = await keyHandle.stat();
    assert(keyStat.size > 0, "hns_tls_key_empty");
  } finally {
    await keyHandle.close();
  }
  const certFile = await openRegularNoSymlinkFile(
    p.tlsCertFile,
    MAX_TLS_FILE_BYTES,
    "hns_tls_cert_file_invalid",
  );
  const certBytes = await certFile.readFile().finally(() => certFile.close());
  assert.equal(hash(certBytes), p.tlsCertSha256, "hns_tls_cert_changed");
  const cert = new X509Certificate(certBytes);
  assert(!cert.ca, "hns_tls_leaf_cert_required");
  const now = Date.now();
  const validFrom = Date.parse(cert.validFrom);
  const validTo = Date.parse(cert.validTo);
  assert(
    Number.isFinite(validFrom) &&
      Number.isFinite(validTo) &&
      now >= validFrom &&
      now <= validTo,
    "hns_tls_cert_validity_window_invalid",
  );
  const sans = extractDnsSans(cert);
  assert(sans.includes(p.hnsHostname), "hns_tls_san_mismatch");
  const spkiSha256 = spkiSha256OfCertificate(cert);
  assert(
    p.allowedSpkiSha256.includes(spkiSha256),
    "hns_tls_spki_pin_mismatch",
  );
  return {
    tlsCertSha256: p.tlsCertSha256,
    spkiSha256,
    sans,
  };
}

/** Exact retained configuration; an existing file is verified, never replaced. */
export async function retainHnsRedirectEntrance(
  value: unknown,
  lease: OperationLease,
) {
  const p = hnsRedirectEntranceFrom(value);
  const bytes = Buffer.from(renderHnsRedirectEntrance(p));
  await lease.assertHeld();
  await privateDirectory(p.dataDirectory);
  await privateDirectory(dirname(p.configurationFile));
  const tlsInfo = await verifyHnsEntranceTlsFiles(p);
  let file;
  try {
    file = await open(
      p.configurationFile,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await lstat(p.configurationFile);
    assert(
      info.isFile() &&
        info.nlink === 1 &&
        !(info.mode & 0o077) &&
        info.uid === process.getuid!(),
      "hns_entrance_configuration_permissions_invalid",
    );
    file = await open(
      p.configurationFile,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      assert(
        (await file.readFile()).equals(bytes),
        "original_hns_entrance_configuration_changed",
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(dirname(p.configurationFile));
    await lease.assertHeld();
    return {
      configurationFile: p.configurationFile,
      sha256: hash(bytes),
      tlsCertSha256: tlsInfo.tlsCertSha256,
      spkiSha256: tlsInfo.spkiSha256,
    };
  }
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(p.configurationFile));
  await lease.assertHeld();
  return {
    configurationFile: p.configurationFile,
    sha256: hash(bytes),
    tlsCertSha256: tlsInfo.tlsCertSha256,
    spkiSha256: tlsInfo.spkiSha256,
  };
}

/** Foreground child of the actual service owner. No detached daemon,
 * systemd mutation, root privilege change, or automatic restart. */
export async function startHnsRedirectEntrance(
  value: unknown,
  lease: OperationLease,
  assertCurrent: () => Promise<void>,
) {
  const p = hnsRedirectEntranceFrom(value);
  const retained = await retainHnsRedirectEntrance(p, lease);
  assert(
    (await realpath(p.executable)) === p.executable &&
      hash(await readFile(p.executable)) === p.executableSha256,
    "hns_entrance_binary_changed",
  );
  await assertCurrent();
  await lease.assertHeld();
  await lease.record("hns-redirect-entrance-start-intent", {
    installationId: p.installationId,
    communityId: p.communityId,
    hnsHostname: p.hnsHostname,
    canonicalOrigin: p.canonicalOrigin,
    executableSha256: p.executableSha256,
    configurationSha256: retained.sha256,
    tlsCertSha256: retained.tlsCertSha256,
    spkiSha256: retained.spkiSha256,
  });
  await assertCurrent();
  const child = spawn(
    p.executable,
    ["run", "--config", p.configurationFile, "--adapter", "caddyfile"],
    {
      cwd: p.dataDirectory,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: p.dataDirectory,
        XDG_DATA_HOME: p.dataDirectory,
        XDG_CONFIG_HOME: p.dataDirectory,
        TZ: "UTC",
      },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  const terminal = new Promise<EntranceTerminal>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) =>
      resolve({ code: null, signal: null, error }),
    );
  });
  let identity: Awaited<ReturnType<typeof processIdentity>> = null;
  let birth: { pid: number; start: string; parent: number } | undefined;
  function childLifetime() {
    assert(child.pid, "hns_entrance_child_pid_unavailable");
    const raw = readFileSync(`/proc/${child.pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
    return { pid: child.pid, start: fields[19]!, parent: Number(fields[1]) };
  }
  function assertOwnedChild() {
    assert(
      birth && birth.parent === process.pid,
      "hns_entrance_birth_unavailable_custody_retained",
    );
    assert.deepEqual(
      childLifetime(),
      birth,
      "hns_entrance_process_changed_custody_retained",
    );
  }
  async function stopOwned() {
    if (child.exitCode !== null || child.signalCode !== null)
      return await terminal;
    assertOwnedChild();
    child.kill("SIGTERM");
    const graceful = await Promise.race([
      terminal,
      delay(7000, null, { ref: false }),
    ]);
    if (graceful) return graceful;
    assertOwnedChild();
    child.kill("SIGKILL");
    const killed = await Promise.race([
      terminal,
      delay(3000, null, { ref: false }),
    ]);
    assert(killed, "hns_entrance_terminal_unavailable_custody_retained");
    return killed;
  }
  try {
    await once(child, "spawn");
    birth = childLifetime();
    assert.equal(birth.parent, process.pid);
    identity = await processIdentity(child.pid!);
    assert(identity, "hns_entrance_identity_unavailable_custody_retained");
    assert.equal(identity.hostStartTicks, birth.start);
    assertOwnedChild();
    await lease.record("hns-redirect-entrance-process", {
      identity,
      configurationSha256: retained.sha256,
      spkiSha256: retained.spkiSha256,
    });
    await assertCurrent();
    await lease.assertHeld();
    assert(
      child.exitCode === null && child.signalCode === null,
      "hns_entrance_start_failed",
    );
  } catch (error) {
    try {
      if (birth) await stopOwned();
      else
        assert(
          !child.pid || child.exitCode !== null || child.signalCode !== null,
          "hns_entrance_identity_unavailable_custody_retained",
        );
    } catch (cleanup) {
      throw new HnsEntranceStartupFailure([error, cleanup], {
        pid: child.pid,
        terminal,
        stop: stopOwned,
      });
    }
    throw error;
  }
  const captured = identity;
  return {
    identity,
    spkiSha256: retained.spkiSha256,
    terminal,
    async stop() {
      const result = await stopOwned();
      assert(
        captured && (await processIdentity(captured.hostPid)) === null,
        "hns_entrance_still_present",
      );
      if (result.error) throw result.error;
      return result;
    },
  };
}

interface EntranceProbeResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  tlsProtocol: string | null;
  peerSpkiSha256: string;
  peerCertSha256: string;
  peerSans: string[];
}

export async function probeEntranceHttps(input: {
  connectHost: string;
  connectPort: number;
  servername: string;
  hostHeader: string;
  path: string;
  headers?: Record<string, string>;
  enforceTls13AndPin?: {
    expectedSan: string;
    allowedSpkiPins: readonly string[];
  };
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<EntranceProbeResult> {
  return await new Promise<EntranceProbeResult>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const succeed = (result: EntranceProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let tlsProtocol: string | null = null;
    let peerSpkiSha256 = "";
    let peerCertSha256 = "";
    let peerSans: string[] = [];

    const req = request(
      {
        hostname: input.connectHost,
        port: input.connectPort,
        servername: input.servername,
        rejectUnauthorized: false,
        agent: false,
        method: "GET",
        path: input.path,
        headers: {
          Host: input.hostHeader,
          ...(input.headers ?? {}),
        },
        timeout: input.timeoutMs,
        signal: input.signal,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += String(chunk);
          if (body.length > MAX_RESPONSE_BYTES) {
            req.destroy(new Error("hns_entrance_response_limit"));
          }
        });
        res.once("error", fail);
        res.once("end", () => {
          if (input.enforceTls13AndPin && peerCertSha256.length !== 64) {
            fail(new Error("hns_entrance_tls_handshake_unverified"));
            return;
          }
          succeed({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            tlsProtocol,
            peerSpkiSha256,
            peerCertSha256,
            peerSans,
          });
        });
      },
    );

    req.on("socket", (socket) => {
      const tlsSocket = socket as TLSSocket;
      tlsSocket.once("secureConnect", () => {
        try {
          tlsProtocol = tlsSocket.getProtocol();
          const peerCert = tlsSocket.getPeerX509Certificate();
          assert(peerCert, "hns_entrance_peer_cert_missing");
          peerSpkiSha256 = spkiSha256OfCertificate(peerCert);
          peerCertSha256 = hash(peerCert.raw);
          peerSans = extractDnsSans(peerCert);
          if (input.enforceTls13AndPin) {
            assert(tlsProtocol === "TLSv1.3", "hns_entrance_tls13_required");
            assert(!peerCert.ca, "hns_tls_leaf_cert_required");
            assert(
              peerSans.includes(input.enforceTls13AndPin.expectedSan),
              "hns_entrance_san_mismatch",
            );
            assert(
              input.enforceTls13AndPin.allowedSpkiPins.includes(peerSpkiSha256),
              "hns_entrance_spki_pin_mismatch",
            );
          }
        } catch (error) {
          req.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });

    req.once("timeout", () => {
      req.destroy(new Error("hns_entrance_probe_timeout"));
    });
    req.once("error", fail);
    req.end();
  });
}

async function readDestinationClientConfig(
  canonicalOrigin: string,
  options: VerifyHnsRedirectEntranceOptions,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const url = new URL(`${canonicalOrigin}/.well-known/pirate-client.json`);
  let rawText: string;
  if (options.destinationTransport) {
    const req = new Request(url.toString(), {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    });
    const res = await options.destinationTransport(req);
    assert(
      !res.redirected && res.status === 200,
      "hns_destination_readback_unavailable",
    );
    rawText = await res.text();
    assert(
      Buffer.byteLength(rawText, "utf8") <= MAX_RESPONSE_BYTES,
      "hns_destination_response_limit",
    );
  } else {
    rawText = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: options.destinationConnectHost ?? url.hostname,
          port: url.port ? Number(url.port) : 443,
          servername: url.hostname,
          ca: options.destinationCa,
          agent: false,
          method: "GET",
          path: "/.well-known/pirate-client.json",
          headers: {
            Host: url.host,
            Accept: "application/json",
          },
          timeout: timeoutMs,
          signal: options.signal,
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += String(chunk);
            if (body.length > MAX_RESPONSE_BYTES) {
              req.destroy(new Error("hns_destination_response_limit"));
            }
          });
          res.once("error", reject);
          res.once("end", () => {
            if (res.statusCode !== 200) {
              reject(new Error("hns_destination_readback_unavailable"));
              return;
            }
            resolve(body);
          });
        },
      );
      req.once("timeout", () => {
        req.destroy(new Error("hns_destination_probe_timeout"));
      });
      req.once("error", reject);
      req.end();
    });
  }
  const parsed: unknown = JSON.parse(rawText);
  return object(parsed);
}

/** Check the registered community before starting a redirect or writing DNS.
 * Read it again in each full verification, even if an earlier check passed. */
export async function verifyHnsRedirectDestination(
  value: unknown,
  options: VerifyHnsRedirectEntranceOptions = {},
): Promise<HnsRedirectEntranceVerification["destination"]> {
  const p = hnsRedirectEntranceFrom(value);
  const clientConfig = await readDestinationClientConfig(
    p.canonicalOrigin,
    options,
    options.timeoutMs ?? 5000,
  );
  return requireDestinationIdentity(clientConfig, p.communityId, p.canonicalOrigin);
}

export function requireDestinationIdentity(
  clientConfig: Record<string, unknown>, communityId: string, origin: string,
): HnsRedirectEntranceVerification["destination"] {
  assert(
    clientConfig.fixture !== true &&
      clientConfig.schema === "pirate.community-client-config/1",
    "hns_destination_schema_invalid",
  );
  assert(
    typeof clientConfig.communityId === "string" &&
      clientConfig.communityId.toLowerCase() === communityId.toLowerCase(),
    "hns_destination_community_mismatch",
  );
  assert.equal(
    clientConfig.canonicalOrigin,
    origin,
    "hns_destination_origin_mismatch",
  );

  return {
    schema: "pirate.community-client-config/1",
    communityId: bytes32(clientConfig.communityId.toLowerCase()),
    canonicalOrigin: origin,
  };
}

/** Read-only verification of an isolated HNS redirect entrance:
 * checks TLS 1.3, exact SNI/SAN, peer SPKI pin without WebPKI CA trust,
 * fixed 302 redirect stripping path/query/Cookie/Authorization with zero
 * Set-Cookie, wrong SPKI/SNI/Host refusal, and destination
 * /.well-known/pirate-client.json communityId + canonicalOrigin continuity. */
export async function verifyHnsRedirectEntrance(
  value: unknown,
  options: VerifyHnsRedirectEntranceOptions = {},
): Promise<HnsRedirectEntranceVerification> {
  const p = hnsRedirectEntranceFrom(value);
  const connectHost = options.connectHost ?? p.bindAddress ?? "127.0.0.1";
  const connectPort = options.connectPort ?? p.httpsPort;
  const timeoutMs = options.timeoutMs ?? 5000;
  const hostHeader =
    p.httpsPort === 443 ? p.hnsHostname : `${p.hnsHostname}:${p.httpsPort}`;
  const expectedLocation = `${p.canonicalOrigin}/`;

  // 1. Positive probe: TLS 1.3, exact SNI/SAN, SPKI pin, fixed 302, input stripping.
  const positive = await probeEntranceHttps({
    connectHost,
    connectPort,
    servername: p.hnsHostname,
    hostHeader,
    path: "/sensitive/path?probe=1&next=other",
    headers: {
      Cookie: "session_id=probe-cookie-value",
      Authorization: "Scheme probe-auth-value",
    },
    enforceTls13AndPin: {
      expectedSan: p.hnsHostname,
      allowedSpkiPins: p.allowedSpkiSha256,
    },
    timeoutMs,
    signal: options.signal,
  });
  assert.equal(positive.tlsProtocol, "TLSv1.3", "hns_entrance_tls13_required");
  assert.equal(positive.status, 302, "hns_entrance_redirect_status_invalid");
  assert.equal(
    positive.headers.location,
    expectedLocation,
    "hns_entrance_redirect_location_invalid",
  );
  assert.equal(
    positive.headers["set-cookie"],
    undefined,
    "hns_entrance_set_cookie_forbidden",
  );
  const cacheControl = String(positive.headers["cache-control"] ?? "");
  assert(
    cacheControl
      .toLowerCase()
      .split(",")
      .map((part) => part.trim())
      .includes("no-store"),
    "hns_entrance_cache_control_no_store_required",
  );
  for (const forbidden of [
    "probe=1",
    "next=other",
    "probe-cookie-value",
    "probe-auth-value",
    "sensitive/path",
  ]) {
    assert(
      !positive.body.includes(forbidden),
      "hns_entrance_stripped_input_echoed",
    );
  }

  // 2. Negative control: wrong SPKI pin must be refused.
  const wrongPin = hash(`wrong-spki-pin:${positive.peerSpkiSha256}`);
  let wrongSpkiRefused = false;
  try {
    await probeEntranceHttps({
      connectHost,
      connectPort,
      servername: p.hnsHostname,
      hostHeader,
      path: "/",
      enforceTls13AndPin: {
        expectedSan: p.hnsHostname,
        allowedSpkiPins: [wrongPin],
      },
      timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    assert(
      error instanceof Error &&
        error.message.includes("hns_entrance_spki_pin_mismatch"),
      "hns_entrance_wrong_spki_unexpected_error",
    );
    wrongSpkiRefused = true;
  }
  assert(wrongSpkiRefused, "hns_entrance_wrong_spki_accepted");

  // 3. Negative control: wrong SNI must be refused.
  const wrongSni =
    p.hnsHostname === "mismatch.hns-invalid"
      ? "other.hns-invalid"
      : "mismatch.hns-invalid";
  const wrongSniHost =
    p.httpsPort === 443 ? wrongSni : `${wrongSni}:${p.httpsPort}`;
  let wrongSniRefused = false;
  try {
    const sniResponse = await probeEntranceHttps({
      connectHost,
      connectPort,
      servername: wrongSni,
      hostHeader: wrongSniHost,
      path: "/",
      timeoutMs,
      signal: options.signal,
    });
    assert(
      sniResponse.status !== 302 &&
        sniResponse.headers.location !== expectedLocation &&
        !sniResponse.peerSans.includes(wrongSni),
      "hns_entrance_wrong_sni_accepted",
    );
    wrongSniRefused = true;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "hns_entrance_wrong_sni_accepted" ||
        error.message === "hns_entrance_probe_timeout")
    ) {
      throw error;
    }
    wrongSniRefused = true;
  }
  assert(wrongSniRefused, "hns_entrance_wrong_sni_accepted");

  // 4. Negative control: wrong Host header (with valid SNI) must be refused.
  const wrongHostBase =
    p.hnsHostname === "attacker.test" ? "other.test" : "attacker.test";
  const wrongHost =
    p.httpsPort === 443 ? wrongHostBase : `${wrongHostBase}:${p.httpsPort}`;
  const hostResponse = await probeEntranceHttps({
    connectHost,
    connectPort,
    servername: p.hnsHostname,
    hostHeader: wrongHost,
    path: "/",
    enforceTls13AndPin: {
      expectedSan: p.hnsHostname,
      allowedSpkiPins: p.allowedSpkiSha256,
    },
    timeoutMs,
    signal: options.signal,
  });
  assert(
    hostResponse.status === 421 ||
      (hostResponse.status >= 400 && hostResponse.status < 500),
    "hns_entrance_wrong_host_accepted",
  );
  assert.equal(
    hostResponse.headers.location,
    undefined,
    "hns_entrance_wrong_host_redirected",
  );

  return {
    schema: "pirate.hns-redirect-entrance-verification/1",
    installationId: p.installationId,
    communityId: p.communityId,
    hnsHostname: p.hnsHostname,
    canonicalOrigin: p.canonicalOrigin,
    tlsProtocol: "TLSv1.3",
    peerSpkiSha256: positive.peerSpkiSha256,
    peerCertSha256: positive.peerCertSha256,
    redirectStatus: 302,
    redirectLocation: expectedLocation,
    cacheControl,
    negativeControls: {
      wrongSpkiRefused: true,
      wrongSniRefused: true,
      wrongHostRefused: true,
      strippedInputsRefusedEcho: true,
    },
    destination: await verifyHnsRedirectDestination(p, options),
  };
}
