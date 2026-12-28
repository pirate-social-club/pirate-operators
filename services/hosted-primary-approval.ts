import { keccak256, zeroAddress } from "viem";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { observeWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { verifyAccountTypedData } from "../packages/community/account-signature-verifier.ts";
import { bytes32, canonical, CommunityError, exact, hashJson, hashText, insist, object, text } from "../packages/community/common.ts";
import { assertDeployment, assertFreshBlock, safeView, signature, type Enrollment } from "../packages/community/hosted-enrollment.ts";
import { allOperations, loadEnrollment, loadOriginalPolicy } from "../packages/community/hosted-enrollment-store.ts";
import { unsignedOperation, type HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import type { ObservedPeer } from "../packages/community/hns-verifier-exchange.ts";
import { directoryV3Abi, web2Binding } from "../packages/community/web2-directory.ts";
import type { Web2InstallationPlanCommitment } from "../packages/community/web2-installation-commitment.ts";

const unauthorized = "hns_primary_recheck_unauthorized";
const expired = "hns_primary_recheck_expired";
const refused = "hns_primary_check_refused";
const unavailable = "hns_primary_check_unavailable";
type Observation = { observed: Readonly<ObservedPeer> | undefined; hostFingerprint: string };
type Checked = Observation & { commitment: Web2InstallationPlanCommitment };
type Row = { sequence: number; record: string };

function identity(e: Enrollment) {
  return { origin: e.plan.config.app.origin, communityId: e.plan.profile.communityId,
    installationId: e.plan.profile.installationId, enrollmentId: e.id };
}

export function requirePrimaryInstallation(r: HostedRuntime, e: Enrollment) {
  const site = r.primary?.installation(e.plan.config.app.origin);
  insist(site && site.enrollmentId === e.id && site.installationId === e.plan.profile.installationId &&
    site.communityId === e.plan.profile.communityId, "hns_verifier_unavailable", 503);
  return site;
}

function requireObservation(r: HostedRuntime, e: Enrollment, check: Observation, previous: number):
  asserts check is Observation & { observed: Readonly<ObservedPeer> } {
  const site = requirePrimaryInstallation(r, e);
  insist(site.previousSequence === previous && site.hostFingerprint === check.hostFingerprint &&
    check.observed && check.observed.ipv4 === site.ipv4 && check.observed.ipv6 === site.ipv6 &&
    check.observed.spkiSha256 === site.spkiSha256, refused, 503);
}

// Sequence zero is immutable, including the original controller signature.
// A competing redemption cannot replace its host after the check.
export async function rememberInstallation(r: HostedRuntime, e: Enrollment, check: Checked) {
  requireObservation(r, e, check, 0);
  const id = e.plan.profile.installationId;
  const record = canonical(check.commitment);
  await r.db.prepare(`INSERT INTO hosted_primary(installation_id,enrollment_id,sequence,request_hash,record)
    VALUES(?,?,0,?,?) ON CONFLICT(installation_id,sequence) DO NOTHING`)
    .bind(id, e.id, hashJson(check.commitment), record).run();
  const saved = await r.db.prepare("SELECT record FROM hosted_primary WHERE installation_id=? AND enrollment_id=? AND sequence=0")
    .bind(id, e.id).first<Row>();
  insist(saved?.record === record, "installation_plan_commitment_mismatch", 409);
}

function newest(r: HostedRuntime, e: Enrollment) {
  return r.db.prepare(`SELECT sequence,record FROM hosted_primary WHERE installation_id=? AND enrollment_id=?
    ORDER BY sequence DESC LIMIT 1`).bind(e.plan.profile.installationId, e.id).first<Row>();
}

async function answered(r: HostedRuntime, requestHash: string) {
  const row = await r.db.prepare("SELECT record FROM hosted_primary WHERE request_hash=? AND sequence>0")
    .bind(requestHash).first<Row>();
  return row ? JSON.parse(row.record) : undefined;
}

function outdated(sequence: number): never {
  throw new CommunityError("hns_primary_recheck_outdated", 409, { newestSequence: sequence });
}

async function issue(r: HostedRuntime, e: Enrollment, check: Observation, previous: number, requestHash: string) {
  requireObservation(r, e, check, previous);
  const sequence = previous + 1;
  insist(Number.isSafeInteger(sequence), unavailable, 503);
  const approval = await r.primary!.sign({ schema: "pirate.hns-primary-approval/1", ...identity(e),
    hostFingerprint: check.hostFingerprint, ...check.observed, issuedAt: r.now(), sequence })
    .catch(() => { throw new CommunityError(unavailable, 503); });
  // D1 executes the comparison and append in one statement. Only return a
  // committed record, including when another attempt won the same request.
  await r.db.prepare(`INSERT INTO hosted_primary(installation_id,enrollment_id,sequence,request_hash,record)
    SELECT ?,?,?,?,? WHERE (SELECT max(sequence) FROM hosted_primary WHERE installation_id=? AND enrollment_id=?)=?
    ON CONFLICT DO NOTHING`)
    .bind(e.plan.profile.installationId, e.id, sequence, requestHash, canonical(approval),
      e.plan.profile.installationId, e.id, previous).run();
  const stored = await answered(r, requestHash);
  if (!stored) outdated((await newest(r, e))!.sequence);
  return stored;
}

export async function registrationApproval(r: HostedRuntime, e: Enrollment,
  operation: { state: string; transactionHash: `0x${string}` | null } | undefined,
  checked: Checked | undefined,
  recover: (commitment: unknown, expected: Enrollment["plan"]["config"]) => Promise<Checked>) {
  if (!r.primary || !operation ||
      !["dispatched", "consumed"].includes(operation.state)) return;
  const row = await newest(r, e);
  if (!row) return;
  if (row.sequence > 0) return JSON.parse(row.record);
  requirePrimaryInstallation(r, e);
  // A dispatch claim alone can precede an interrupted or lost submission.
  if (operation.state === "dispatched") {
    if (!operation.transactionHash) return;
    const tx = await r.client.getTransaction({ hash: operation.transactionHash });
    if (tx.hash !== operation.transactionHash) return;
  }
  let check = checked;
  if (!check) {
    const commitment = JSON.parse(row.record);
    if (operation.state === "consumed") {
      // Match status settlement to the original registrar permission.
      const original = { ...r, policy: await loadOriginalPolicy(r.db, e) };
      const { expected, safe } = await currentConfiguration(original, e);
      check = await recover(commitment, expected);
      await confirmSafeView(original, safe);
    } else {
      // A dispatch alone still requires the original configuration.
      check = await recover(commitment, e.plan.config);
    }
  }
  insist(canonical(check.commitment) === row.record, refused, 503);
  await issue(r, e, check, 0, hashJson({ firstApproval: e.id }));
  return JSON.parse((await newest(r, e))!.record);
}

function parseRequest(body: Record<string, unknown>) {
  try {
    exact(body, ["schema", "message", "controllerSignature"]);
    insist(body.schema === "pirate.hns-primary-recheck/1", unauthorized);
    const m = object(body.message);
    exact(m, ["origin", "communityId", "installationId", "enrollmentId", "hostFingerprint",
      "previousSequence", "nonce", "validUntil"]);
    const decimal = (value: unknown) => {
      insist(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 2n ** 64n, unauthorized);
      return BigInt(value);
    };
    const message = { origin: text(m.origin, 261), communityId: bytes32(m.communityId),
      installationId: bytes32(m.installationId), enrollmentId: bytes32(m.enrollmentId),
      hostFingerprint: bytes32(m.hostFingerprint), previousSequence: decimal(m.previousSequence),
      nonce: bytes32(m.nonce), validUntil: decimal(m.validUntil) };
    insist(message.previousSequence > 0n && message.previousSequence < BigInt(Number.MAX_SAFE_INTEGER), unauthorized);
    return { message, controllerSignature: signature(body.controllerSignature) };
  } catch { throw new CommunityError(unauthorized, 409); }
}

// Reprove the original registration from its own receipt. Revision two
// may add the reviewed learning contract and change nothing else.
async function practiceSuccessor(r: HostedRuntime, e: Enrollment, blockNumber: bigint) {
  const { profile, config } = e.plan;
  const pin = r.primary!.practice(config.app.origin);
  insist(pin && config.configurationRevision === 1 && config.learningRecords === zeroAddress, unauthorized, 409);
  const op = (await allOperations(r.db, e.id)).find(row => row.kind === "registration");
  insist(op?.raw && op.tx_hash, unavailable, 503);
  const original = await observeWeb2Registration(r.client, {
    ...unsignedOperation(op), schema: "pirate.web2-directory-original/3", plan: e.plan,
    rawTransaction: op.raw, transactionHash: op.tx_hash,
  });
  insist(original.status === "consumed" && original.receipt.blockNumber <= blockNumber, unavailable, 503);
  const address = pin.learningRecords;
  const code = await r.client.getCode({ address, blockNumber });
  insist(code && code !== "0x" && keccak256(code) === pin.learningRecordsRuntimeHash, unauthorized, 409);
  const call = { address, abi: learningResultsV5Abi, blockNumber } as const;
  const [communityId, directory, runtime, admitted] = await Promise.all([
    r.client.readContract({ ...call, functionName: "communityId" }),
    r.client.readContract({ ...call, functionName: "directory" }),
    r.client.readContract({ ...call, functionName: "directoryRuntimeHash" }),
    r.client.readContract({ ...call, functionName: "isAdmitted" }),
  ]);
  insist(communityId === profile.communityId && directory.toLowerCase() === profile.directory &&
    runtime === profile.directoryCodeHash && admitted, unauthorized, 409);
  const expected = { ...config, configurationRevision: 2, learningRecords: address };
  const { uri } = await preparePin(new TextEncoder().encode(canonical(expected)), "application/json");
  return { expected, uri };
}

async function currentConfiguration(r: HostedRuntime, e: Enrollment) {
  const { profile, config } = e.plan;
  assertDeployment(r.policy, e.plan);
  const safe = await safeView(r.client, r.policy, r.now);
  const call = { address: profile.directory, abi: directoryV3Abi,
    args: [profile.communityId], blockNumber: safe.number } as const;
  const [community, binding, origin] = await Promise.all([
    r.client.readContract({ ...call, functionName: "getCommunity" }),
    r.client.readContract({ ...call, functionName: "getBinding" }),
    r.client.readContract({ ...call, functionName: "getOrigin" }),
  ]);
  const current = community.configuration, revision = community.configurationRevision;
  insist(canonical(binding) === canonical(web2Binding(profile)) &&
    origin.sha256Digest === hashText(config.app.origin) && origin.revision === 1n && origin.controllerRevision === 1n &&
    current.controller.toLowerCase() === config.controller && current.publisher.toLowerCase() === config.publisher &&
    current.operatorPayments.toLowerCase() === config.operatorPayments && (revision === 1n || revision === 2n),
    unauthorized, 409);
  const { expected, uri } = revision === 1n ? { expected: config, uri: e.plan.uri } :
    await practiceSuccessor(r, e, safe.number);
  insist(current.learningRecords.toLowerCase() === expected.learningRecords &&
    current.sha256Digest === hashJson(expected) && current.uri === uri, unauthorized, 409);
  return { expected, safe };
}

async function confirmSafeView(r: HostedRuntime, safe: Awaited<ReturnType<typeof safeView>>) {
  insist((await r.client.getBlock({ blockNumber: safe.number })).hash === safe.hash, unavailable, 503);
  assertFreshBlock(safe, r.policy, r.now());
}

async function authorize(r: HostedRuntime, request: ReturnType<typeof parseRequest>) {
  const { message, controllerSignature } = request;
  const e = await loadEnrollment(r.db, message.enrollmentId);
  const { profile, config } = e.plan;
  insist(r.primary?.listed(message.origin) && message.origin === config.app.origin &&
    message.installationId === profile.installationId && message.communityId === profile.communityId, unauthorized, 409);
  const { expected, safe } = await currentConfiguration(r, e);
  const valid = await verifyAccountTypedData(r.client, {
    address: config.controller, signature: controllerSignature, blockNumber: safe.number,
    data: {
      domain: { name: "Pirate Handshake Primary", version: "1", chainId: profile.chainId, verifyingContract: profile.directory },
      primaryType: "PrimaryRecheck", types: { PrimaryRecheck: [
        { name: "origin", type: "string" }, { name: "communityId", type: "bytes32" },
        { name: "installationId", type: "bytes32" }, { name: "enrollmentId", type: "bytes32" },
        { name: "hostFingerprint", type: "bytes32" }, { name: "previousSequence", type: "uint64" },
        { name: "nonce", type: "bytes32" }, { name: "validUntil", type: "uint64" },
      ] }, message,
    },
  });
  await confirmSafeView(r, safe);
  insist(valid, unauthorized, 409);
  return { e, expected };
}

export async function recheckPrimary(r: HostedRuntime, body: Record<string, unknown>,
  observe: (e: Enrollment, expected: Enrollment["plan"]["config"]) => Promise<Observation>) {
  const request = parseRequest(body);
  const { enrollmentId, previousSequence, validUntil, hostFingerprint } = request.message;
  const result = (primaryApproval: unknown) => ({ schema: "pirate.hns-primary-recheck-result/1", enrollmentId, primaryApproval });
  const requestHash = hashJson(body);
  const saved = await answered(r, requestHash);
  if (saved) return result(saved);
  const now = BigInt(r.now());
  insist(validUntil > now && validUntil <= now + 90n * 86400n, expired, 409);
  const { e, expected } = await authorize(r, request);
  const row = await newest(r, e);
  insist(row && row.sequence > 0, unauthorized, 409);
  if (row.sequence !== Number(previousSequence)) {
    const concurrent = await answered(r, requestHash);
    if (concurrent) return result(concurrent);
    outdated(row.sequence);
  }
  insist(requirePrimaryInstallation(r, e).previousSequence === row.sequence, refused, 503);
  const check = await observe(e, expected);
  insist("0x" + check.hostFingerprint === hostFingerprint, refused, 503);
  insist(validUntil > BigInt(r.now()), expired, 409);
  return result(await issue(r, e, check, row.sequence, requestHash));
}

export function primaryError(error: unknown) {
  if (error instanceof CommunityError) {
    if (error.status === 400 || error.status === 413 || error.status === 415) return new CommunityError(unauthorized, 409);
    if ([expired, "hns_primary_recheck_outdated"].includes(error.code)) return error;
    if ([unauthorized, "enrollment_not_found", "invalid_signature"].includes(error.code))
      return new CommunityError(unauthorized, 409);
    if ([refused, "hns_name_missing", "hns_sources_disagree"].includes(error.code) || error.code.startsWith("installation_"))
      return new CommunityError(refused, 503);
  }
  return new CommunityError(unavailable, 503);
}
