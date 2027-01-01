/** Dedicated nonfunded fresh-host Ed25519 issuer library for Linux Web2
 * provisioning (#230). Zero side effects on import, exclusive 0600 48-byte DER
 * PKCS8 custody in a canonical 0700 directory outside captured roots, and
 * strict pre-sign admission validating requests, open start pairs, active
 * millisecond window, generation 1, and bootstrap release inventory before
 * writing either external output file. */
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { canonical } from "../../packages/community/common.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { address } from "../../packages/community/manifest-core.ts";
import { directoryInstanceId, sharedBytes32 } from "../../packages/community/shared-identity.ts";
import { privateDirectory, privateFile, safeId, syncDirectory } from "./backend-state.ts";
import {
  FIRST_GRANT_BOOTSTRAP_SCHEMA,
  verifyFirstGrantBootstrapEvidence,
  type FirstGrantBootstrapEvidence,
} from "./web2-grant-transport.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { verifyWeb2BootstrapRelease, type InstalledArtifactVerificationScope, type Web2BootstrapRelease } from "./installed-release.ts";
import {
  defaultOwnerWindowMs,
  runWeb2HostProvision,
  type SigningEventRecord,
  type Web2HostProvisionConfig,
  type Web2ProvisionSignatureKind,
} from "./web2-host-provision.ts";
import { reviewWeb2Successor, type SuccessorReview } from "./web2-host-successor-issuer.ts";

export interface Web2HostIssuerPublic {
  schema: "pirate.web2-host-issuer-public/1";
  trust: TrustAnchor;
  issuerDigest: string;
}

export interface InitWeb2HostIssuerInput {
  issuerDir: string;
  keyId: string;
  excludeRoots: readonly string[];
}

export interface SignWeb2HostProvisionInput {
  issuerDir: string;
  provisionConfigFile: string;
  attemptId: string;
  expectedCommitmentDigest: string;
  bootstrapOutFile: string;
  bindingPolicyOutFile: string;
  now?: () => number;
  verificationScope?: InstalledArtifactVerificationScope;
}

const KEY_FILE = "issuer-ed25519.pkcs8.der";
const PUBLIC_FILE = "issuer-public.json";
const ED25519_PKCS8_BYTES = 48;
const HEX64 = /^[a-f0-9]{64}$/;
const KINDS: readonly Web2ProvisionSignatureKind[] = ["bootstrap", "binding-policy"];

function absPath(value: unknown, code = "web2_issuer_path_invalid"): string {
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

function exactKeys(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), code);
  assert.deepEqual(Object.keys(value as Record<string, unknown>).sort(), [...keys].sort(), code);
  return value as Record<string, unknown>;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

async function resolveDeepestPath(target: string): Promise<string> {
  const clean = absPath(target);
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

async function assertDisjointFromRoots(
  target: string,
  roots: readonly string[],
  code = "web2_issuer_directory_overlap_refused",
): Promise<void> {
  const canonicalTarget = await resolveDeepestPath(target);
  for (const root of roots) {
    const cleanRoot = absPath(root);
    const canonicalRoot = await resolveDeepestPath(cleanRoot);
    assert(
      !pathsOverlap(target, cleanRoot) && !pathsOverlap(canonicalTarget, canonicalRoot),
      code,
    );
  }
}

async function assertExactIssuerDir(issuerDir: string): Promise<void> {
  await privateDirectory(issuerDir);
  const st = await lstat(issuerDir);
  assert.equal(st.mode & 0o777, 0o700, "web2_issuer_directory_mode_invalid");
}

async function writeExclusiveBytes(path: string, bytes: Uint8Array): Promise<void> {
  const fh = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.chmod(0o600);
    assert.equal((await fh.stat()).mode & 0o777, 0o600, "web2_issuer_file_mode_invalid");
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await syncDirectory(dirname(path));
}

async function readOptionalPrivateJSON<T>(path: string): Promise<T | null> {
  try {
    return await readPrivateJSON<T>(path, 16 * 1024 ** 2);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Initialize a dedicated Ed25519 issuer in a private canonical 0700 directory
 * disjoint from required non-empty excluded roots. Never overwrites existing
 * keys or exposes private key bytes. */
export async function initWeb2HostIssuer(input: InitWeb2HostIssuerInput): Promise<Web2HostIssuerPublic> {
  const issuerDir = absPath(input.issuerDir);
  assert(safeId(input.keyId), "web2_issuer_key_id_invalid");
  assert(Array.isArray(input.excludeRoots) && input.excludeRoots.length > 0, "web2_issuer_exclude_roots_required");
  await assertDisjointFromRoots(issuerDir, input.excludeRoots);
  try {
    await assertExactIssuerDir(issuerDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(issuerDir, { recursive: true, mode: 0o700 });
    await assertExactIssuerDir(issuerDir);
  }
  const keyPath = join(issuerDir, KEY_FILE);
  const pubPath = join(issuerDir, PUBLIC_FILE);
  for (const p of [keyPath, pubPath]) {
    try {
      await lstat(p);
      assert.fail("web2_issuer_already_initialized");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const spki = (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
  const trust: TrustAnchor = { keyId: input.keyId, spki };
  const issuerDigest = canonicalPublicKeyIdentity(trust);
  const pubDoc: Web2HostIssuerPublic = {
    schema: "pirate.web2-host-issuer-public/1",
    trust,
    issuerDigest,
  };
  try {
    assert.equal(pkcs8.length, ED25519_PKCS8_BYTES, "web2_issuer_keypair_mismatch");
    await writeExclusiveBytes(keyPath, pkcs8);
  } finally {
    pkcs8.fill(0);
  }
  await writeExclusiveBytes(pubPath, Buffer.from(canonical(pubDoc) + "\n"));
  return pubDoc;
}

/** The issuer's public record, checked without its key. */
export function web2HostIssuerPublic(raw: unknown): Web2HostIssuerPublic {
  const doc = exactKeys(raw, ["schema", "trust", "issuerDigest"], "web2_issuer_public_invalid");
  const trustObj = exactKeys(doc.trust, ["keyId", "spki"], "web2_issuer_public_invalid");
  assert(
    doc.schema === "pirate.web2-host-issuer-public/1" &&
      typeof trustObj.keyId === "string" &&
      safeId(trustObj.keyId) &&
      typeof trustObj.spki === "string" &&
      typeof doc.issuerDigest === "string" &&
      HEX64.test(doc.issuerDigest),
    "web2_issuer_public_invalid",
  );
  const trust: TrustAnchor = { keyId: trustObj.keyId, spki: trustObj.spki };
  const pubKey = createPublicKey({ key: Buffer.from(trust.spki, "base64"), format: "der", type: "spki" });
  assert.equal(pubKey.asymmetricKeyType, "ed25519", "web2_issuer_public_invalid");
  const canonicalSpki = (pubKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
  assert.equal(trust.spki, canonicalSpki, "web2_issuer_public_invalid");
  assert.equal(canonicalPublicKeyIdentity(trust), doc.issuerDigest, "web2_issuer_public_invalid");
  return { schema: "pirate.web2-host-issuer-public/1", trust, issuerDigest: doc.issuerDigest };
}

/** Read verified public trust anchor and DER SPKI issuerDigest without touching
 * private key material. */
export async function readWeb2HostIssuerPublic(issuerDirInput: string): Promise<Web2HostIssuerPublic> {
  const issuerDir = absPath(issuerDirInput);
  await assertExactIssuerDir(issuerDir);
  return web2HostIssuerPublic(await readPrivateJSON<unknown>(join(issuerDir, PUBLIC_FILE), 65536));
}

function collectProvisionRoots(cfg: Web2HostProvisionConfig): string[] {
  const roots: string[] = [
    ...Object.values(cfg.directories),
    dirname(cfg.keyAgentSocket),
    dirname(cfg.keyAuthenticationFile),
    dirname(cfg.managedInputsFile),
    dirname(cfg.bindingPolicyBody.currentAdmissionFile),
    dirname(cfg.bindingPolicyBody.ingress.configurationFile),
    cfg.bootstrapBody.root,
    cfg.bindingPolicyBody.graph.releaseRoot,
    cfg.bindingPolicyBody.ingress.dataDirectory,
  ];
  const stateRoots = cfg.bindingPolicyBody.graph.stateRoots as Record<string, string | undefined>;
  const redirect = cfg.bindingPolicyBody.ingress.hnsRedirect;
  if (redirect) roots.push(dirname(redirect.tlsCertFile), dirname(redirect.tlsKeyFile));
  if (stateRoots && typeof stateRoots === "object") {
    for (const rootPath of Object.values(stateRoots)) {
      if (typeof rootPath === "string" && rootPath.length > 0) roots.push(rootPath);
    }
  }
  if (
    cfg.bindingPolicyBody.telegram?.enabled &&
    typeof cfg.bindingPolicyBody.telegram.stateRoot === "string" &&
    cfg.bindingPolicyBody.telegram.stateRoot.length > 0
  ) {
    roots.push(cfg.bindingPolicyBody.telegram.stateRoot);
  }
  return roots.map((r) => absPath(r));
}

/** Explicitly admitted offline signing of a prepared #230 attempt. Validates
 * #230 status, commitment.json active millisecond window, generation 1, trust,
 * directory disjointness, raw request bodies, open start pairs, and bootstrap
 * release inventory BEFORE writing any external output file. Supports partial
 * retry after #230 accepted one kind (never re-signing an already-approved kind). */
export async function signWeb2HostProvisionAttempt(input: SignWeb2HostProvisionInput) {
  const now = input.now ?? Date.now;
  const issuerDir = absPath(input.issuerDir);
  const provisionConfigFile = absPath(input.provisionConfigFile);
  const bootstrapOutFile = absPath(input.bootstrapOutFile, "web2_issuer_output_location_invalid");
  const bindingPolicyOutFile = absPath(input.bindingPolicyOutFile, "web2_issuer_output_location_invalid");
  assert(safeId(input.attemptId), "web2_issuer_attempt_id_invalid");
  assert(HEX64.test(input.expectedCommitmentDigest), "web2_issuer_commitment_invalid");
  assert(bootstrapOutFile !== bindingPolicyOutFile, "web2_issuer_output_location_invalid");

  const issuer = await readWeb2HostIssuerPublic(issuerDir);
  assert(input.expectedCommitmentDigest !== issuer.issuerDigest, "web2_issuer_commitment_conflated");

  // 1. Validate via #230 read-only status
  const status = (await runWeb2HostProvision(provisionConfigFile, "status")) as {
    issuerDigest: string;
    commitmentDigest: string;
    incompleteStarts: SigningEventRecord[];
    reusableSignatures: string[];
  };
  assert.equal(status.issuerDigest, issuer.issuerDigest, "web2_issuer_trust_mismatch");
  assert.equal(status.commitmentDigest, input.expectedCommitmentDigest, "web2_issuer_commitment_mismatch");

  // 2. Validate #230 config trust, policy generation 1, root disjointness, and output locations
  const cfg = await readPrivateJSON<Web2HostProvisionConfig>(provisionConfigFile, 16 * 1024 ** 2);
  assert.equal(cfg.bindingPolicyBody.generation, 1, "web2_issuer_policy_generation_invalid");
  assert(
    cfg.trust.keyId === issuer.trust.keyId &&
      cfg.trust.spki === issuer.trust.spki &&
      canonicalPublicKeyIdentity(cfg.trust) === issuer.issuerDigest,
    "web2_issuer_trust_mismatch",
  );
  const provisionRoots = collectProvisionRoots(cfg);
  await assertDisjointFromRoots(issuerDir, provisionRoots);

  const firstGrantOutFile =
    cfg.firstGrant !== undefined
      ? absPath(cfg.firstGrant.evidenceFile, "web2_issuer_output_location_invalid")
      : undefined;
  if (firstGrantOutFile !== undefined) {
    assert(
      firstGrantOutFile !== bootstrapOutFile && firstGrantOutFile !== bindingPolicyOutFile,
      "web2_issuer_output_location_invalid",
    );
  }
  const attemptsRoot = join(absPath(cfg.directories.provisionStateDirectory), "attempts");
  const forbiddenOutRoots = [...provisionRoots, attemptsRoot, issuerDir];
  for (const outPath of [bootstrapOutFile, bindingPolicyOutFile, ...(firstGrantOutFile ? [firstGrantOutFile] : [])]) {
    await assertDisjointFromRoots(outPath, forbiddenOutRoots, "web2_issuer_output_location_invalid");
    await privateDirectory(dirname(outPath));
    try {
      const st = await lstat(outPath);
      assert(!st.isSymbolicLink() && st.isFile(), "web2_issuer_output_location_invalid");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  // 3. Validate commitment.json and active millisecond owner window
  const commitment = await readPrivateJSON<{
    schema: string;
    installationId: string;
    issuerDigest: string;
    commitmentDigest: string;
    policyIssuedAt: number;
    policyExpiresAt: number;
  }>(join(absPath(cfg.directories.provisionStateDirectory), "commitment.json"), 65536);
  assert(
    commitment.schema === "pirate.web2-host-provision-commitment-record/1" &&
      commitment.installationId === cfg.installationId &&
      commitment.issuerDigest === issuer.issuerDigest &&
      commitment.commitmentDigest === input.expectedCommitmentDigest,
    "web2_issuer_commitment_mismatch",
  );
  const ownerWindow = defaultOwnerWindowMs(commitment.policyIssuedAt, commitment.policyExpiresAt);
  const nowMs = now();
  assert(ownerWindow.issuedAt <= nowMs && nowMs < ownerWindow.expiresAt, "web2_issuer_window_inactive");

  const expectedBodies: Record<Web2ProvisionSignatureKind, Record<string, unknown>> = {
    bootstrap: cfg.bootstrapBody as unknown as Record<string, unknown>,
    "binding-policy": {
      ...cfg.bindingPolicyBody,
      issuedAt: ownerWindow.issuedAt,
      expiresAt: ownerWindow.expiresAt,
    } as unknown as Record<string, unknown>,
  };
  const expectedSchemas: Record<Web2ProvisionSignatureKind, string> = {
    bootstrap: "pirate.linux-web2-bootstrap-release/1",
    "binding-policy": "pirate.web2-runtime-binding-policy/1",
  };

  // 4. Validate attempt, open starts (or verified #230 status reuse), and raw request bodies
  const attemptDir = join(attemptsRoot, input.attemptId);
  await privateDirectory(attemptDir);
  const attemptMeta = await readPrivateJSON<{
    schema: string;
    attemptId: string;
    installationId: string;
    issuerDigest: string;
    commitmentDigest: string;
  }>(join(attemptDir, "attempt.json"), 65536);
  assert(
    attemptMeta.schema === "pirate.web2-provision-attempt/1" &&
      attemptMeta.attemptId === input.attemptId &&
      attemptMeta.installationId === cfg.installationId &&
      attemptMeta.issuerDigest === issuer.issuerDigest &&
      attemptMeta.commitmentDigest === input.expectedCommitmentDigest,
    "web2_issuer_attempt_mismatch",
  );

  const reusableFromStatus = new Set(status.reusableSignatures ?? []);
  const outByKind: Record<Web2ProvisionSignatureKind, string> = {
    bootstrap: bootstrapOutFile,
    "binding-policy": bindingPolicyOutFile,
  };
  const rawBodies = {} as Record<Web2ProvisionSignatureKind, Record<string, unknown>>;
  const approvedReuseKinds = new Set<Web2ProvisionSignatureKind>();

  for (const kind of KINDS) {
    const start = await readOptionalPrivateJSON<SigningEventRecord>(join(attemptDir, `start-${kind}.json`));
    const end = await readOptionalPrivateJSON<SigningEventRecord>(join(attemptDir, `end-${kind}.json`));
    assert(end === null, "web2_issuer_attempt_already_closed");
    try {
      await lstat(join(attemptDir, `signed-${kind}.json`));
      assert.fail("web2_issuer_attempt_reconcile_required");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (start === null && reusableFromStatus.has(kind)) {
      // Already approved in #230 state: never re-sign; require matching external output on disk.
      assert(
        (await readOptionalPrivateJSON(join(attemptDir, `request-${kind}.json`))) === null,
        "web2_issuer_request_body_invalid",
      );
      approvedReuseKinds.add(kind);
      rawBodies[kind] = expectedBodies[kind];
      continue;
    }

    assert(start !== null, "web2_issuer_open_start_required");
    const openInStatus = status.incompleteStarts.some(
      (s) =>
        s.attemptId === input.attemptId &&
        s.kind === kind &&
        s.issuerDigest === issuer.issuerDigest &&
        s.commitmentDigest === input.expectedCommitmentDigest &&
        s.candidateDigest === start.candidateDigest,
    );
    assert(openInStatus, "web2_issuer_open_start_required");

    const rawReq = await readPrivateJSON<unknown>(join(attemptDir, `request-${kind}.json`), 16 * 1024 ** 2);
    const req = exactKeys(
      rawReq,
      ["schema", "attemptId", "kind", "issuerDigest", "commitmentDigest", "candidateDigest", "body"],
      "web2_issuer_request_body_invalid",
    );
    const body = req.body as Record<string, unknown>;
    assert(
      req.schema === "pirate.web2-provision-signing-request/1" &&
        req.attemptId === input.attemptId &&
        req.kind === kind &&
        req.issuerDigest === issuer.issuerDigest &&
        req.commitmentDigest === input.expectedCommitmentDigest &&
        req.candidateDigest === start.candidateDigest &&
        body !== null &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        body.schema === expectedSchemas[kind] &&
        canonicalDigest(body) === req.candidateDigest &&
        canonical(body) === canonical(expectedBodies[kind]),
      "web2_issuer_request_body_invalid",
    );
    rawBodies[kind] = body;
  }

  // 5. Inspect existing external outputs (strict envelope key whitelist; fail closed on mismatch)
  const existingSigned: Partial<Record<Web2ProvisionSignatureKind, SignedRecord<unknown>>> = {};
  for (const kind of KINDS) {
    const existingRaw = await readOptionalPrivateJSON<unknown>(outByKind[kind]);
    if (existingRaw === null) {
      assert(!approvedReuseKinds.has(kind), "web2_issuer_output_mismatch");
      continue;
    }
    const envelope = exactKeys(existingRaw, ["schema", "keyId", "body", "signature"], "web2_issuer_output_mismatch");
    let verified: unknown;
    try {
      verified = verifyRecord(envelope as unknown as SignedRecord<unknown>, issuer.trust);
    } catch {
      assert.fail("web2_issuer_output_mismatch");
    }
    assert.equal(canonical(verified), canonical(rawBodies[kind]), "web2_issuer_output_mismatch");
    existingSigned[kind] = envelope as unknown as SignedRecord<unknown>;
  }

  // 5b. Sign any missing open kinds first so the exact signed binding-policy
  // record digest is available to bind into first-grant-bootstrap.json.
  const signedByKind: Partial<Record<Web2ProvisionSignatureKind, SignedRecord<unknown>>> = { ...existingSigned };
  const needed = KINDS.filter((k) => !signedByKind[k] && !approvedReuseKinds.has(k));
  const existingFgRaw =
    cfg.firstGrant !== undefined && firstGrantOutFile !== undefined
      ? await readOptionalPrivateJSON<unknown>(firstGrantOutFile)
      : null;

  let firstGrantBody: FirstGrantBootstrapEvidence | undefined;
  let existingFirstGrant: SignedRecord<FirstGrantBootstrapEvidence> | undefined;
  let signedFirstGrant: SignedRecord<FirstGrantBootstrapEvidence> | undefined;
  let needFirstGrant = false;

  const buildFirstGrantBody = (signedBindingPolicy: SignedRecord<unknown>): FirstGrantBootstrapEvidence => {
    const bp = rawBodies["binding-policy"] as {
      origin: string;
      issuedAt: number;
      expiresAt: number;
      preassignedCommunityKey?: string;
      publisherCustody?: { publisher: string };
      graph: { allowedOrigins: string[] };
    };
    assert(
      bp.preassignedCommunityKey && bp.publisherCustody && cfg.wizard.controller,
      "web2_issuer_request_body_invalid",
    );
    const parsedPolicy = parsePolicyDocument(cfg.wizard.policy);
    const admissionPolicy = (
      cfg.wizard.configuration as { policies?: { admission?: { version: string; sha256: `0x${string}` } } }
    )?.policies?.admission;
    assert(admissionPolicy, "web2_issuer_request_body_invalid");
    return {
      schema: FIRST_GRANT_BOOTSTRAP_SCHEMA,
      installationId: cfg.installationId,
      generation: 1,
      serviceOrigin: cfg.firstGrant!.serviceOrigin,
      ...(cfg.firstGrant!.managedOrigin !== cfg.firstGrant!.serviceOrigin
        ? { managedOrigin: cfg.firstGrant!.managedOrigin }
        : {}),
      siteOrigin: bp.origin,
      communityId: directoryInstanceId(
        parsedPolicy.deployment.chainId,
        sharedBytes32(bp.preassignedCommunityKey),
      ).toLowerCase() as `0x${string}`,
      directory: address(parsedPolicy.deployment.directory),
      ownerWallet: address(cfg.wizard.controller),
      publisher: address(bp.publisherCustody.publisher),
      policy: {
        version: admissionPolicy.version,
        sha256: admissionPolicy.sha256,
      },
      credentialSha256: cfg.firstGrant!.credentialSha256,
      inputsTrust: cfg.managedInputsTrust,
      managedInputsFile: cfg.managedInputsFile,
      bindingPolicyDigest: canonicalDigest(signedBindingPolicy),
      publishingWindow: cfg.firstGrant!.publishingWindow,
      issuedAt: bp.issuedAt,
      expiresAt: bp.expiresAt,
    };
  };

  const inspectExistingFirstGrant = (body: FirstGrantBootstrapEvidence) => {
    if (existingFgRaw === null) return undefined;
    const envelope = exactKeys(existingFgRaw, ["schema", "keyId", "body", "signature"], "web2_issuer_output_mismatch");
    let verified: unknown;
    try {
      verified = verifyRecord(envelope as unknown as SignedRecord<unknown>, issuer.trust);
    } catch {
      assert.fail("web2_issuer_output_mismatch");
    }
    assert.equal(canonical(verified), canonical(body), "web2_issuer_output_mismatch");
    return envelope as unknown as SignedRecord<FirstGrantBootstrapEvidence>;
  };

  if (cfg.firstGrant !== undefined && firstGrantOutFile !== undefined && signedByKind["binding-policy"]) {
    firstGrantBody = buildFirstGrantBody(signedByKind["binding-policy"]);
    existingFirstGrant = inspectExistingFirstGrant(firstGrantBody);
    signedFirstGrant = existingFirstGrant;
    needFirstGrant = signedFirstGrant === undefined;
  } else if (cfg.firstGrant !== undefined && firstGrantOutFile !== undefined) {
    needFirstGrant = true;
  }

  // 6. Sign any missing open kinds (and optional first-grant evidence) using the same 0600 Ed25519 key
  if (needed.length > 0 || needFirstGrant) {
    await withIssuerKey(issuerDir, issuer, async pkcs8 => {
      for (const kind of needed) {
        const signed: SignedRecord<Record<string, unknown>> = signRecord(rawBodies[kind], issuer.trust, pkcs8);
        assert.equal(canonical(verifyRecord(signed, issuer.trust)), canonical(rawBodies[kind]));
        signedByKind[kind] = signed;
      }
      if (cfg.firstGrant !== undefined && firstGrantOutFile !== undefined && firstGrantBody === undefined) {
        assert(signedByKind["binding-policy"], "web2_issuer_output_mismatch");
        firstGrantBody = buildFirstGrantBody(signedByKind["binding-policy"]);
        existingFirstGrant = inspectExistingFirstGrant(firstGrantBody);
        signedFirstGrant = existingFirstGrant;
        needFirstGrant = signedFirstGrant === undefined;
      }
      if (needFirstGrant && firstGrantBody !== undefined) {
        const signed = signRecord(firstGrantBody, issuer.trust, pkcs8);
        verifyFirstGrantBootstrapEvidence(signed, issuer.trust, {
          installationId: cfg.installationId,
          attended: {
            managedInputsFile: cfg.managedInputsFile,
            inputsTrust: cfg.managedInputsTrust,
          },
          bindingPolicyDigest: firstGrantBody.bindingPolicyDigest,
          siteOrigin: firstGrantBody.siteOrigin,
          publisher: firstGrantBody.publisher,
          communityId: firstGrantBody.communityId,
          allowedOrigins: (rawBodies["binding-policy"] as { graph: { allowedOrigins: string[] } }).graph.allowedOrigins,
          policyWindow: {
            issuedAt: firstGrantBody.issuedAt,
            expiresAt: firstGrantBody.expiresAt,
          },
          now,
        });
        signedFirstGrant = signed;
      }
    });
  }

  // 7. Verify full bootstrap release inventory BEFORE writing any output file
  await verifyWeb2BootstrapRelease(signedByKind.bootstrap as SignedRecord<Web2BootstrapRelease>, issuer.trust, input.verificationScope);

  // 8. Write newly signed outputs exclusively (never overwriting)
  const statuses: Record<Web2ProvisionSignatureKind, "created" | "reused"> = {
    bootstrap: existingSigned.bootstrap ? "reused" : "created",
    "binding-policy": existingSigned["binding-policy"] ? "reused" : "created",
  };
  for (const kind of needed) {
    await writeExclusiveBytes(outByKind[kind], Buffer.from(canonical(signedByKind[kind]) + "\n"));
  }
  if (needFirstGrant && firstGrantOutFile !== undefined && signedFirstGrant !== undefined) {
    await writeExclusiveBytes(firstGrantOutFile, Buffer.from(canonical(signedFirstGrant) + "\n"));
  }

  return {
    action: "sign" as const,
    attemptId: input.attemptId,
    issuerDigest: issuer.issuerDigest,
    commitmentDigest: input.expectedCommitmentDigest,
    files: {
      bootstrap: statuses.bootstrap,
      bindingPolicy: statuses["binding-policy"],
      ...(signedFirstGrant ? { firstGrant: existingFirstGrant ? ("reused" as const) : ("created" as const) } : {}),
    },
    digests: {
      bootstrapRecordDigest: canonicalDigest(signedByKind.bootstrap),
      bindingPolicyRecordDigest: canonicalDigest(signedByKind["binding-policy"]),
      ...(signedFirstGrant ? { firstGrantRecordDigest: canonicalDigest(signedFirstGrant) } : {}),
    },
    paths: {
      bootstrapOut: bootstrapOutFile,
      bindingPolicyOut: bindingPolicyOutFile,
      ...(firstGrantOutFile ? { firstGrantOut: firstGrantOutFile } : {}),
    },
  };
}

// Key custody stays private to the two fixed host ceremonies.
export async function withIssuerKey(
  issuerDir: string, issuer: Web2HostIssuerPublic, use: (bytes: Buffer) => Promise<void>,
) {
  const keyHandle = await privateFile(join(issuerDir, KEY_FILE), ED25519_PKCS8_BYTES);
  let pkcs8: Buffer | undefined;
  try {
    assert.equal((await keyHandle.stat()).mode & 0o777, 0o600, "web2_issuer_key_mode_invalid");
    pkcs8 = await keyHandle.readFile();
    assert.equal(pkcs8.length, ED25519_PKCS8_BYTES, "web2_issuer_keypair_mismatch");
    const privObj = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
    assert.equal(privObj.asymmetricKeyType, "ed25519", "web2_issuer_keypair_mismatch");
    const derivedSpki = (createPublicKey(privObj).export({ format: "der", type: "spki" }) as Buffer).toString("base64");
    assert.equal(derivedSpki, issuer.trust.spki, "web2_issuer_keypair_mismatch");
    await use(pkcs8);
  } finally {
    pkcs8?.fill(0);
    await keyHandle.close();
  }
}

/** Only the two re-derived records for one independently approved next generation.
 * No arbitrary signing input, time override, or dynamic agent purposes. */
export async function signWeb2HostSuccessor(input: SuccessorReview) {
  const review = { ...input };
  const issuerDir = absPath(review.issuerDir);
  absPath(review.prepareFile);
  const issuer = await readWeb2HostIssuerPublic(issuerDir);
  const { bootstrap, policy, bootstrapFile, bindingPolicyFile, roots, current } =
    await reviewWeb2Successor(review, issuer.trust, assertDisjointFromRoots);

  async function existing<T>(path: string, body: T): Promise<SignedRecord<T> | undefined> {
    await assertDisjointFromRoots(absPath(path), [...roots, issuerDir]);
    await privateDirectory(dirname(path));
    try {
      const stat = await lstat(path);
      assert(stat.isFile() && (stat.mode & 0o777) === 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const record = await readPrivateJSON<SignedRecord<T>>(path, 16 * 1024 ** 2);
    exactKeys(record, ["schema", "keyId", "body", "signature"], "web2_issuer_output_mismatch");
    assert.equal(canonicalDigest(verifyRecord(record, issuer.trust)), canonicalDigest(body));
    return record;
  }

  // Validate both destinations before opening the key. A partial retry can
  // fill a missing record, never overwrite or re-sign a retained one.
  const retainedBootstrap = await existing(bootstrapFile, bootstrap);
  const retainedPolicy = await existing(bindingPolicyFile, policy);
  let signedBootstrap = retainedBootstrap;
  let signedPolicy = retainedPolicy;
  if (!signedBootstrap || !signedPolicy) {
    await current();
    await withIssuerKey(issuerDir, issuer, async pkcs8 => {
      await current();
      signedBootstrap ??= signRecord(bootstrap, issuer.trust, pkcs8);
      signedPolicy ??= signRecord(policy, issuer.trust, pkcs8);
    });
  }
  assert(signedBootstrap && signedPolicy);
  await verifyWeb2BootstrapRelease(signedBootstrap, issuer.trust);
  await current();
  if (!retainedBootstrap) await writeExclusiveBytes(bootstrapFile, Buffer.from(canonical(signedBootstrap) + "\n"));
  if (!retainedPolicy) {
    assert(await existing(bootstrapFile, bootstrap));
    await current();
    await writeExclusiveBytes(bindingPolicyFile, Buffer.from(canonical(signedPolicy) + "\n"));
  }
  assert(await existing(bootstrapFile, bootstrap) && await existing(bindingPolicyFile, policy));
  return {
    generation: policy.generation, planDigest: review.planDigest,
    bootstrapRecordDigest: canonicalDigest(signedBootstrap), bindingPolicyRecordDigest: canonicalDigest(signedPolicy),
  };
}
