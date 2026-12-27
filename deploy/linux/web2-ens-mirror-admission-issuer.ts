#!/usr/bin/env node
/** Host Ed25519 issuer for signed Web2 ENS mirror admission records
 * (pirate.web2-ens-mirror-admission/1). Zero side effects on import;
 * executes as a CLI when invoked directly. */
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseCheckedPageReceipt,
  parseMemberInstall,
  type Web2EnsMirrorConfig,
} from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { canonical } from "../../packages/community/common.ts";
import { privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import {
  readSignedWeb2EnsMirrorAdmission,
  validateWeb2EnsMirrorAdmission,
  type Web2EnsMirrorAdmission,
} from "./web2-ens-mirror.ts";
import { readWeb2HostIssuerPublic } from "./web2-host-issuer.ts";

async function signEnsRecord<T extends Web2EnsMirrorAdmission | ReturnType<typeof parseMemberInstall>>(
  issuerDir: string, issuer: Awaited<ReturnType<typeof readWeb2HostIssuerPublic>>, body: T,
) {
  const keyHandle = await privateFile(join(issuerDir, KEY_FILE), ED25519_PKCS8_BYTES);
  let pkcs8: Buffer | undefined;
  try {
    assert.equal((await keyHandle.stat()).mode & 0o777, 0o600, "web2_issuer_key_mode_invalid");
    pkcs8 = await keyHandle.readFile();
    assert.equal(pkcs8.length, ED25519_PKCS8_BYTES, "web2_issuer_keypair_mismatch");
    const signingKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
    assert.equal(signingKey.asymmetricKeyType, "ed25519", "web2_issuer_keypair_mismatch");
    const derivedSpki = (
      createPublicKey(signingKey).export({ format: "der", type: "spki" }) as Buffer
    ).toString("base64");
    assert.equal(derivedSpki, issuer.trust.spki, "web2_issuer_keypair_mismatch");
    const signed = signRecord(body, issuer.trust, pkcs8);
    assert.equal(canonical(verifyRecord(signed, issuer.trust)), canonical(body));
    return signed;
  } finally {
    pkcs8?.fill(0);
    await keyHandle.close();
  }
}

/** Only the canonical record shown on the paired names page can be signed. */
export async function signApprovedMember(issuerDir: string, expectedIssuer: string, value: unknown, approved: string) {
  const body = parseMemberInstall(value);
  assert.equal(canonicalDigest(body), approved, "host_setup_ens_member_changed");
  const issuer = await readWeb2HostIssuerPublic(issuerDir);
  assert.equal(issuer.issuerDigest, expectedIssuer, "host_setup_issuer_changed");
  return signEnsRecord(issuerDir, issuer, body);
}

export interface IssueWeb2EnsMirrorAdmissionInput {
  issuerDir: string;
  installationId: string;
  canonicalOrigin: string;
  receiptFile: string;
  /** First installation only. The standalone listener CLI cannot supply this. */
  member?: SignedRecord<unknown>;
  carFile: string;
  ensConfig: Web2EnsMirrorConfig;
  outFile: string;
}

export interface IssueWeb2EnsMirrorAdmissionResult {
  action: "issue-ens-mirror-admission";
  issuerDigest: string;
  installationId: string;
  canonicalOrigin: string;
  rootCid: string;
  carSha256: string;
  admissionRecordDigest: string;
  outFile: string;
}

const KEY_FILE = "issuer-ed25519.pkcs8.der";
const ED25519_PKCS8_BYTES = 48;
const MAX_RECEIPT_BYTES = 65_536;
const MAX_CAR_BYTES = 64 * 1024 * 1024;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,96}$/;
const USAGE =
  "usage: web2-ens-mirror-admission-issuer.ts --issuer-dir <abs-dir> --installation-id <id> --canonical-origin <https-origin> --receipt <abs-json> --car-file <abs-car> --rpc-url <https-url> --key-label <label> [--expected-ipns <k51...>] --allow-create <true|false> [--ens <name.eth>] --out <abs-json>";

function absPath(value: unknown, code: string): string {
  assert(
    typeof value === "string" &&
      value.length > 1 &&
      value.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      isAbsolute(value) &&
      normalize(value) === value &&
      !value.endsWith("/"),
    code,
  );
  return value;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

async function resolveDeepestPath(target: string, code: string): Promise<string> {
  const clean = absPath(target, code);
  const tail: string[] = [];
  let cur = clean;
  for (;;) {
    try {
      const resolved = await realpath(cur);
      return tail.length ? join(resolved, ...tail.reverse()) : resolved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(cur);
      if (parent === cur) return clean;
      tail.push(cur.slice(parent === "/" ? 1 : parent.length + 1));
      cur = parent;
    }
  }
}

async function readBoundedNonSymlinkJson(path: string, maxBytes: number): Promise<unknown> {
  assert.equal(await realpath(path), path, "web2_ens_admission_receipt_symlink_refused");
  const before = await lstat(path);
  assert(
    before.isFile() && !before.isSymbolicLink() && before.size <= maxBytes,
    "web2_ens_admission_receipt_invalid",
  );
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const actual = await handle.stat();
    assert(
      actual.dev === before.dev &&
        actual.ino === before.ino &&
        actual.isFile() &&
        actual.size <= maxBytes,
      "web2_ens_admission_receipt_invalid",
    );
    const bytes = await handle.readFile();
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } finally {
    await handle.close();
  }
}

async function writeExclusiveBytes(path: string, bytes: Uint8Array): Promise<void> {
  const fh = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.chmod(0o600);
    assert.equal((await fh.stat()).mode & 0o777, 0o600, "web2_ens_admission_output_mode_invalid");
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await syncDirectory(dirname(path));
}

/** Validate receipt, 0600 CAR digest, installation pins, ENS mirror config,
 * and disjoint 0700 output parent, then sign and exclusively write a verified
 * pirate.web2-ens-mirror-admission/1 record using the host Ed25519 issuer. */
export async function issueWeb2EnsMirrorAdmission(
  input: IssueWeb2EnsMirrorAdmissionInput,
): Promise<IssueWeb2EnsMirrorAdmissionResult> {
  const issuerDir = absPath(input.issuerDir, "web2_ens_admission_issuer_dir_invalid");
  const receiptFile = absPath(input.receiptFile, "web2_ens_admission_receipt_path_invalid");
  const carFile = absPath(input.carFile, "web2_ens_admission_car_path_invalid");
  const outFile = absPath(input.outFile, "web2_ens_admission_output_path_invalid");
  assert(outFile !== carFile && outFile !== receiptFile, "web2_ens_admission_output_path_invalid");

  // 1. Verify existing 0700 host issuer public metadata and disjoint output path
  const issuer = await readWeb2HostIssuerPublic(issuerDir);
  const canonicalIssuerDir = await resolveDeepestPath(
    issuerDir,
    "web2_ens_admission_issuer_dir_invalid",
  );
  const canonicalOutFile = await resolveDeepestPath(
    outFile,
    "web2_ens_admission_output_path_invalid",
  );
  assert(
    !pathsOverlap(outFile, issuerDir) && !pathsOverlap(canonicalOutFile, canonicalIssuerDir),
    "web2_ens_admission_output_overlap_refused",
  );

  const outDir = dirname(outFile);
  await privateDirectory(outDir);
  const outDirStat = await lstat(outDir);
  assert.equal(outDirStat.mode & 0o777, 0o700, "web2_ens_admission_output_dir_mode_invalid");
  try {
    await lstat(outFile);
    assert.fail("web2_ens_admission_output_exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // 2. Match a member receipt to the separately approved installation.
  const rawReceipt = await readBoundedNonSymlinkJson(receiptFile, MAX_RECEIPT_BYTES);
  const receipt = parseCheckedPageReceipt(rawReceipt);
  if (receipt.schema === "pirate.member-offline-check/1") {
    assert(input.member, "web2_ens_member_approval_required");
    const approved = parseMemberInstall(verifyRecord(input.member, issuer.trust));
    assert.equal(canonical(receipt.member), canonical(approved), "web2_ens_member_approval_changed");
  } else assert(input.member === undefined, "web2_ens_member_receipt_required");

  // 3. Validate 0600 non-symlink carFile and SHA-256 digest against receipt
  const carHandle = await privateFile(carFile, MAX_CAR_BYTES);
  let carSha256: string;
  try {
    const carStat = await carHandle.stat();
    assert.equal(carStat.mode & 0o777, 0o600, "web2_ens_admission_car_mode_invalid");
    assert(carStat.size > 0, "web2_ens_admission_car_empty");
    const carBytes = await carHandle.readFile();
    carSha256 = createHash("sha256").update(carBytes).digest("hex");
  } finally {
    await carHandle.close();
  }
  assert.equal(carSha256, receipt.carSha256, "web2_ens_admission_car_digest_mismatch");

  // 4. Validate full admission payload via canonical admission validator
  const admission = validateWeb2EnsMirrorAdmission(
    {
      schema: "pirate.web2-ens-mirror-admission/1",
      installationId: input.installationId,
      canonicalOrigin: input.canonicalOrigin,
      receipt,
      carFile,
      ensConfig: input.ensConfig,
    },
    {
      installationId: input.installationId,
      canonicalOrigin: input.canonicalOrigin,
    },
  );

  // 5. Load 0600 48-byte DER PKCS8 signing material, verify SPKI matches trust, sign, and zero
  const signed = await signEnsRecord(issuerDir, issuer, admission);

  // 6. Write exclusively (0600, O_CREAT|O_EXCL|O_NOFOLLOW) and round-trip verify from disk
  await writeExclusiveBytes(outFile, Buffer.from(canonical(signed) + "\n"));
  const roundTrip = await readSignedWeb2EnsMirrorAdmission({
    admissionFile: outFile,
    optional: false,
    trust: issuer.trust,
    installationId: admission.installationId,
    canonicalOrigin: admission.canonicalOrigin,
  });
  assert(roundTrip !== null, "web2_ens_admission_roundtrip_failed");
  assert.equal(canonical(roundTrip), canonical(admission), "web2_ens_admission_roundtrip_failed");

  return {
    action: "issue-ens-mirror-admission",
    issuerDigest: issuer.issuerDigest,
    installationId: admission.installationId,
    canonicalOrigin: admission.canonicalOrigin,
    rootCid: admission.receipt.rootCid,
    carSha256: admission.receipt.carSha256,
    admissionRecordDigest: canonicalDigest(signed),
    outFile,
  };
}

export function redactAdmissionIssuerCliError(error: unknown): string {
  if (error instanceof Error) {
    if (SAFE_ERROR_CODE.test(error.message)) return error.message;
    const errno = (error as NodeJS.ErrnoException).code;
    if (typeof errno === "string" && /^[A-Z0-9_]{2,32}$/.test(errno)) {
      return `web2_ens_admission_fs_${errno.toLowerCase()}`;
    }
  }
  return "web2_ens_admission_issuer_failed";
}

export function parseWeb2EnsMirrorAdmissionIssuerArgs(
  args: readonly string[],
): IssueWeb2EnsMirrorAdmissionInput {
  let issuerDir: string | undefined;
  let installationId: string | undefined;
  let canonicalOrigin: string | undefined;
  let receiptFile: string | undefined;
  let carFile: string | undefined;
  let rpcUrl: string | undefined;
  let keyLabel: string | undefined;
  let expectedIpns: string | undefined;
  let allowCreateRaw: string | undefined;
  let ens: string | undefined;
  let outFile: string | undefined;
  const seen = new Set<string>();

  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    assert(typeof flag === "string" && flag.startsWith("--"), "web2_ens_admission_cli_args_invalid");
    assert(!seen.has(flag), "web2_ens_admission_cli_duplicate_flag");
    seen.add(flag);
    assert(
      typeof value === "string" && value.length > 0 && !value.startsWith("--"),
      "web2_ens_admission_cli_args_invalid",
    );
    if (flag === "--issuer-dir") issuerDir = value;
    else if (flag === "--installation-id") installationId = value;
    else if (flag === "--canonical-origin") canonicalOrigin = value;
    else if (flag === "--receipt") receiptFile = value;
    else if (flag === "--car-file") carFile = value;
    else if (flag === "--rpc-url") rpcUrl = value;
    else if (flag === "--key-label") keyLabel = value;
    else if (flag === "--expected-ipns") expectedIpns = value;
    else if (flag === "--allow-create") allowCreateRaw = value;
    else if (flag === "--ens") ens = value;
    else if (flag === "--out") outFile = value;
    else assert.fail("web2_ens_admission_cli_args_invalid");
  }

  assert(
    typeof issuerDir === "string" &&
      issuerDir.startsWith("/") &&
      typeof installationId === "string" &&
      typeof canonicalOrigin === "string" &&
      typeof receiptFile === "string" &&
      receiptFile.startsWith("/") &&
      typeof carFile === "string" &&
      carFile.startsWith("/") &&
      typeof rpcUrl === "string" &&
      typeof keyLabel === "string" &&
      (allowCreateRaw === "true" || allowCreateRaw === "false") &&
      typeof outFile === "string" &&
      outFile.startsWith("/"),
    "web2_ens_admission_cli_args_invalid",
  );

  return {
    issuerDir,
    installationId,
    canonicalOrigin,
    receiptFile,
    carFile,
    ensConfig: {
      rpcUrl,
      keyLabel,
      ...(expectedIpns !== undefined ? { expectedIpns } : {}),
      allowCreate: allowCreateRaw === "true",
      ...(ens !== undefined ? { ens } : {}),
    },
    outFile,
  };
}

export async function runWeb2EnsMirrorAdmissionIssuerCli(
  args: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void } = {},
) {
  const writeOut = io.stdout ?? ((line: string) => process.stdout.write(line));
  const writeErr = io.stderr ?? ((line: string) => process.stderr.write(line));
  try {
    const parsed = parseWeb2EnsMirrorAdmissionIssuerArgs(args);
    const result = await issueWeb2EnsMirrorAdmission(parsed);
    writeOut(JSON.stringify(result) + "\n");
    return { ok: true as const, result };
  } catch (error) {
    const code = redactAdmissionIssuerCliError(error);
    writeErr(
      JSON.stringify({
        error: code,
        ...(code === "web2_ens_admission_cli_args_invalid" ? { usage: USAGE } : {}),
      }) + "\n",
    );
    return { ok: false as const, error: code };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outcome = await runWeb2EnsMirrorAdmissionIssuerCli(process.argv.slice(2));
  if (!outcome.ok) process.exitCode = 1;
}
