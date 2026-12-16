#!/usr/bin/env node
/**
 * Offline, zero-network, zero-secret handoff verifier and request projector
 * for harness/wizard-driver.ts and harness/enrollment-origin-cli.ts.
 */
import { isIPv4 } from "node:net";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createJSON, installationReference, privateDirectory, safeId } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { canonical, CommunityError, exact, hashJson, insist, object, text } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { managedDigest } from "../packages/release/managed-publishing-admission.ts";
import type { DriverHold } from "./wizard-driver-protocol.ts";

type Row = Record<string, unknown>;

const HANDOFF_SCHEMA = "pirate.wizard-driver-handoff/1", HANDBACK_SCHEMA = "pirate.managed-install-handback/1";
const MAX_HANDOFF_BYTES = 65_536;
const ADDRESS_RE = /^0x[a-f0-9]{40}(?![\s\S])/, POS_INT_RE = /^[1-9][0-9]*(?![\s\S])/;
const HEX64_RE = /^[a-f0-9]{64}(?![\s\S])/, HEX32_RE = /^[a-f0-9]{32}(?![\s\S])/;
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![\s\S])/, SECRET_REF_RE = /^[A-Z][A-Z0-9_]{1,95}(?![\s\S])/;

const EXPECTED_BINDING_KEYS = [
  "scope", "origin", "controller", "publisher", "serviceOrigin", "hostInstallationId",
  "communityId", "directoryInstallationId", "chainId", "directory", "communityKey",
  "enrollmentId", "configUri", "commitment", "policyHash", "noticeSha256",
] as const;
const REPORT_BINDING_KEYS = [
  ...EXPECTED_BINDING_KEYS, "target", "hostPolicyHash", "issuerHash",
  "configurationSha256", "registrar", "registrarRevision",
] as const;
const ORIGINAL_KEYS = [
  "installationId", "planId", "planDigest", "binding", "identity",
  "transactionHash", "blockHash", "blockNumber", "enrollmentDigest",
] as const;
const SCOPE_KEYS = [
  "installationId", "planId", "planDigest", "transactionHash", "communityId",
  "profileHash", "grantSha256", "selectionDigest", "admissionReference", "pinCustody",
] as const;
const STEP_KEYS: Record<DriverHold, readonly string[]> = {
  dns: ["schema", "step", "requestId", "challenge", "selection", "serverIpv4"],
  enrollment: ["schema", "step", "requestId", "installationId", "planId", "planDigest", "binding", "identity"],
  registration: ["schema", "step", "requestId", "original", "review"],
  delivery: ["schema", "step", "requestId", "original", "review", "registration", "pending"],
  health: ["schema", "step", "requestId", "scope", "commitment", "delivery"],
};
const SUBCOMMANDS: Record<string, { required: readonly string[]; optional?: readonly string[] }> = {
  "dns-ready": { required: ["handoff-dir", "checkpoint", "receipt"] },
  "enrollment-ready": { required: ["handoff-dir", "checkpoint", "report"] },
  "registration-ready": { required: ["handoff-dir", "checkpoint", "report"] },
  "delivery-ready": { required: ["handoff-dir", "checkpoint", "commitment", "handback", "seal", "delivery", "restart", "scope"] },
  "health-ready": { required: ["handoff-dir", "checkpoint", "attach", "health"], optional: ["scope"] },
  "enrollment-request": {
    required: ["deployment", "journal", "target", "trust", "host-policy", "wizard-plan", "out"],
    optional: ["service-policy", "notice-sha256", "host-installation-id", "enrollment"],
  },
};
const ALL_FLAGS = [
  "handoff-dir", "checkpoint", "receipt", "report", "commitment", "handback", "seal", "delivery",
  "restart", "scope", "attach", "health", "deployment", "journal", "target", "trust", "host-policy",
  "wizard-plan", "service-policy", "notice-sha256", "host-installation-id", "enrollment", "out",
] as const;

function nonEmpty(value: unknown, code: string, max = 4096): string {
  const s = text(value, max); insist(s.trim().length > 0, code); return s;
}
function absPath(value: string | undefined, code = "handoff_path_invalid"): string {
  insist(typeof value === "string" && value.startsWith("/") && !value.includes("\0"), code); return value;
}
function matches(actual: Row, expected: Row, code: string) {
  for (const [field, value] of Object.entries(expected)) insist(value !== undefined && actual[field] === value, code);
}
function exactOptional(value: Row, required: readonly string[], optional: readonly string[]) {
  const allowed = new Set([...required, ...optional]);
  insist(required.every((k) => Object.hasOwn(value, k)) && Object.keys(value).every((k) => allowed.has(k)), "invalid_fields");
}
function checkTarget(value: unknown) {
  const t = object(value);
  exactOptional(t, ["prefix", "accountId", "workerId", "databaseId", "packageDigest"], ["projectId", "registrarReference"]);
  for (const k of ["prefix", "accountId", "workerId", "databaseId"]) nonEmpty(t[k], "enrollment_target_invalid", 256);
  managedDigest(t.packageDigest);
  if (t.projectId !== undefined) nonEmpty(t.projectId, "enrollment_target_invalid", 128);
  if (t.registrarReference !== undefined) nonEmpty(t.registrarReference, "enrollment_target_invalid", 128);
}

function checkBinding(bindingValue: unknown, expectedValue: unknown) {
  const b = object(bindingValue), expected = object(expectedValue);
  exact(b, REPORT_BINDING_KEYS);
  exact(expected, EXPECTED_BINDING_KEYS);
  matches(b, expected, "enrollment_binding_mismatch");
  insist(b.scope === "service-wide" && b.chainId === 6343, "enrollment_binding_mismatch");
  insist(ADDRESS_RE.test(String(b.registrar)) && POS_INT_RE.test(String(b.registrarRevision)), "enrollment_registrar_invalid");
  insist([b.controller, b.publisher, b.directory].every((a) => ADDRESS_RE.test(String(a))), "enrollment_address_invalid");
  checkTarget(b.target);
  for (const f of ["hostPolicyHash", "issuerHash", "configurationSha256", "communityId", "directoryInstallationId",
    "communityKey", "enrollmentId", "commitment", "policyHash", "noticeSha256"]) managedDigest(b[f]);
  return b;
}

function checkArmedReport(reportValue: unknown, expectedBinding: unknown) {
  const report = object(reportValue);
  exact(report, ["binding", "review", "pending", "phase", "originalHash"]);
  insist(report.phase === "armed" && report.pending === null && report.originalHash === null, "enrollment_report_not_armed");
  managedDigest(report.review);
  checkBinding(report.binding, expectedBinding);
  return report;
}

function checkOriginal(value: unknown) {
  const o = object(value);
  exact(o, ORIGINAL_KEYS);
  insist(installationReference(o.installationId as string) && typeof o.planDigest === "string" && HEX64_RE.test(o.planDigest) &&
    typeof o.blockNumber === "string" && POS_INT_RE.test(o.blockNumber), "handoff_original_invalid");
  nonEmpty(o.planId, "handoff_original_invalid", 256);
  for (const f of ["identity", "transactionHash", "blockHash", "enrollmentDigest"]) managedDigest(o[f]);
  exact(object(o.binding), EXPECTED_BINDING_KEYS);
  return o;
}

function checkScope(value: unknown, original?: Row) {
  const s = object(value);
  exact(s, SCOPE_KEYS);
  insist(installationReference(s.installationId as string) && typeof s.planDigest === "string" &&
    HEX64_RE.test(s.planDigest) && s.pinCustody === "community", "scope_invalid");
  nonEmpty(s.planId, "scope_invalid", 256);
  nonEmpty(s.admissionReference, "scope_invalid", 256);
  for (const f of ["transactionHash", "communityId", "profileHash", "grantSha256", "selectionDigest"]) managedDigest(s[f]);
  if (original) {
    matches(s, {
      installationId: original.installationId, planId: original.planId, planDigest: original.planDigest,
      transactionHash: original.transactionHash, communityId: object(original.binding).communityId, pinCustody: "community",
    }, "delivery_scope_mismatch");
  }
  return s;
}

function checkMachineReceipt(value: unknown, action: "seal" | "attach" | "health", commitment: string) {
  const r = object(value);
  if (action === "seal") { exactOptional(r, ["action", "commitment", "sealDigest"], ["targetDigest"]); managedDigest(r.sealDigest); }
  else exactOptional(r, ["action", "commitment"], ["targetDigest"]);
  if (r.targetDigest !== undefined) managedDigest(r.targetDigest);
  insist(r.action === action && managedDigest(r.commitment) === commitment, "machine_receipt_mismatch");
  return r;
}

async function loadHandoff(handoffDir: string, step: DriverHold, checkpointRaw: string) {
  await privateDirectory(handoffDir);
  const checkpoint = managedDigest(checkpointRaw);
  const saved = object(await readPrivateJSON(join(handoffDir, step + ".json"), MAX_HANDOFF_BYTES));
  exact(saved, STEP_KEYS[step]);
  insist(saved.schema === HANDOFF_SCHEMA && saved.step === step, "handoff_step_mismatch");
  nonEmpty(saved.requestId, "handoff_request_id_invalid", 128);
  insist(hashJson(saved) === checkpoint, "handoff_checkpoint_mismatch");
  return { checkpoint, saved };
}

async function writeReady(handoffDir: string, step: DriverHold, checkpoint: string, payload: Row) {
  insist(Buffer.byteLength(JSON.stringify(payload) + "\n", "utf8") <= MAX_HANDOFF_BYTES, "handoff_payload_too_large");
  const written = await createJSON(handoffDir, step + "-ready", payload);
  return { step, checkpoint, path: join(handoffDir, written.relativePath), sha256: written.sha256 };
}

async function handleDnsReady(v: Record<string, string>) {
  const handoffDir = absPath(v["handoff-dir"]);
  const { checkpoint, saved } = await loadHandoff(handoffDir, "dns", v.checkpoint!);
  const sel = object(saved.selection), challenge = object(saved.challenge);
  exact(sel, ["hostname", "name"]);
  exact(challenge, ["txtName", "value", "expiresAt"]);
  const hostname = nonEmpty(sel.hostname, "dns_handoff_invalid", 253);
  nonEmpty(sel.name, "dns_handoff_invalid", 128);
  const serverIpv4 = nonEmpty(saved.serverIpv4, "dns_handoff_invalid", 64);
  insist(isIPv4(serverIpv4) && challenge.txtName === "_pirate-challenge." + hostname &&
    nonEmpty(challenge.value, "dns_handoff_invalid"), "dns_handoff_invalid");
  insist(typeof challenge.expiresAt === "number" && Number.isSafeInteger(challenge.expiresAt) &&
    challenge.expiresAt > Date.now(), "dns_challenge_expired");
  const receipt = object(await readPrivateJSON(absPath(v.receipt), MAX_HANDOFF_BYTES));
  exact(receipt, ["hostname", "txtName", "txtValue", "serverIpv4", "routingAddresses"]);
  insist(receipt.hostname === hostname && receipt.txtName === challenge.txtName &&
    receipt.txtValue === challenge.value && receipt.serverIpv4 === serverIpv4, "dns_receipt_mismatch");
  insist(Array.isArray(receipt.routingAddresses) && receipt.routingAddresses.length > 0 &&
    receipt.routingAddresses.every((ip) => typeof ip === "string" && ip === serverIpv4), "dns_routing_mismatch");
  return writeReady(handoffDir, "dns", checkpoint, { checkpoint });
}

async function handleEnrollmentReady(v: Record<string, string>) {
  const handoffDir = absPath(v["handoff-dir"]);
  const { checkpoint, saved } = await loadHandoff(handoffDir, "enrollment", v.checkpoint!);
  insist(installationReference(saved.installationId as string) && typeof saved.planDigest === "string" &&
    HEX64_RE.test(saved.planDigest), "enrollment_handoff_invalid");
  nonEmpty(saved.planId, "enrollment_handoff_invalid", 256);
  managedDigest(saved.identity);
  const report = checkArmedReport(await readPrivateJSON(absPath(v.report), MAX_HANDOFF_BYTES), saved.binding);
  insist(object(report.binding).hostInstallationId === saved.installationId, "enrollment_binding_mismatch");
  return writeReady(handoffDir, "enrollment", checkpoint, { checkpoint, report });
}

async function handleRegistrationReady(v: Record<string, string>) {
  const handoffDir = absPath(v["handoff-dir"]);
  const { checkpoint, saved } = await loadHandoff(handoffDir, "registration", v.checkpoint!);
  const original = checkOriginal(saved.original), review = managedDigest(saved.review);
  const enrollmentReady = object(await readPrivateJSON(join(handoffDir, "enrollment-ready.json"), MAX_HANDOFF_BYTES));
  exact(enrollmentReady, ["checkpoint", "report"]);
  managedDigest(enrollmentReady.checkpoint);
  const armed = checkArmedReport(enrollmentReady.report, original.binding);
  insist(armed.review === review, "registration_review_mismatch");
  const report = object(await readPrivateJSON(absPath(v.report), MAX_HANDOFF_BYTES));
  exact(report, ["binding", "review", "pending", "phase", "originalHash", "registration"]);
  insist(report.phase === "closed" && report.originalHash === null && report.review === review &&
    hashJson(report.binding) === hashJson(armed.binding), "registration_report_mismatch");
  const pending = object(report.pending);
  exact(pending, ["nonce", "requestHash"]);
  insist(typeof pending.nonce === "number" && Number.isSafeInteger(pending.nonce) && pending.nonce >= 0, "registration_nonce_invalid");
  managedDigest(pending.requestHash);
  const reg = object(report.registration);
  exact(reg, ["transactionHash", "nonce", "blockNumber", "blockHash", "communityId", "safeBlockNumber", "safeBlockHash"]);
  matches(reg, {
    transactionHash: original.transactionHash, blockNumber: original.blockNumber,
    blockHash: original.blockHash, communityId: object(original.binding).communityId,
  }, "registration_receipt_mismatch");
  insist(reg.nonce === pending.nonce, "registration_nonce_mismatch");
  managedDigest(reg.safeBlockHash);
  insist(typeof reg.safeBlockNumber === "string" && POS_INT_RE.test(reg.safeBlockNumber) &&
    BigInt(reg.safeBlockNumber) >= BigInt(reg.blockNumber as string), "registration_safe_block_invalid");
  if (reg.safeBlockNumber === reg.blockNumber) insist(reg.safeBlockHash === reg.blockHash, "registration_safe_hash_mismatch");
  return writeReady(handoffDir, "registration", checkpoint, { checkpoint, report });
}

async function handleDeliveryReady(v: Record<string, string>) {
  const handoffDir = absPath(v["handoff-dir"]);
  const { checkpoint, saved } = await loadHandoff(handoffDir, "delivery", v.checkpoint!);
  const original = checkOriginal(saved.original);
  managedDigest(saved.review);
  const commitment = managedDigest(v.commitment);
  const handback = object(await readPrivateJSON(absPath(v.handback), MAX_HANDOFF_BYTES));
  exact(handback, ["schema", "installationId", "serviceStopped", "agentStopped", "leaseReleased", "evidenceDigest"]);
  matches(handback, { schema: HANDBACK_SCHEMA, installationId: original.installationId,
    serviceStopped: true, agentStopped: true, leaseReleased: true }, "delivery_handback_mismatch");
  managedDigest(handback.evidenceDigest);
  const seal = checkMachineReceipt(await readPrivateJSON(absPath(v.seal), MAX_HANDOFF_BYTES), "seal", commitment);
  const delivery = object(await readPrivateJSON(absPath(v.delivery), MAX_HANDOFF_BYTES));
  exact(delivery, ["commitment", "sealDigest", "handbackDigest", "recordDigest", "credentialDigest"]);
  matches(delivery, { commitment, sealDigest: seal.sealDigest, handbackDigest: hashJson(handback) }, "delivery_receipt_mismatch");
  managedDigest(delivery.recordDigest);
  managedDigest(delivery.credentialDigest);
  const restart = object(await readPrivateJSON(absPath(v.restart), MAX_HANDOFF_BYTES));
  exact(restart, ["serviceRunning", "agentRunning", "agentStartedFirst", "recordDigest", "credentialDigest", "evidenceDigest"]);
  matches(restart, { serviceRunning: true, agentRunning: true, agentStartedFirst: true,
    recordDigest: delivery.recordDigest, credentialDigest: delivery.credentialDigest }, "delivery_restart_mismatch");
  managedDigest(restart.evidenceDigest);
  const scope = checkScope(await readPrivateJSON(absPath(v.scope), MAX_HANDOFF_BYTES), original);
  return writeReady(handoffDir, "delivery", checkpoint, { checkpoint, handback, seal, delivery, restart, scope });
}

async function handleHealthReady(v: Record<string, string>) {
  const handoffDir = absPath(v["handoff-dir"]);
  const { checkpoint, saved } = await loadHandoff(handoffDir, "health", v.checkpoint!);
  const commitment = managedDigest(saved.commitment);
  managedDigest(saved.delivery);
  const scope = checkScope(saved.scope);
  if (v.scope !== undefined) insist(hashJson(checkScope(await readPrivateJSON(absPath(v.scope), MAX_HANDOFF_BYTES))) === hashJson(scope), "health_scope_mismatch");
  const attach = checkMachineReceipt(await readPrivateJSON(absPath(v.attach), MAX_HANDOFF_BYTES), "attach", commitment);
  const health = checkMachineReceipt(await readPrivateJSON(absPath(v.health), MAX_HANDOFF_BYTES), "health", commitment);
  return writeReady(handoffDir, "health", checkpoint, { checkpoint, scope, attach, health });
}

async function handleEnrollmentRequest(v: Record<string, string>) {
  const deployment = absPath(v.deployment), journal = absPath(v.journal), outPath = absPath(v.out);
  insist(deployment !== journal && outPath.endsWith(".json"), "enrollment_request_paths_invalid");
  const outDir = dirname(outPath), outName = basename(outPath, ".json");
  insist(safeId(outName), "enrollment_request_name_invalid");
  await Promise.all([privateDirectory(deployment), privateDirectory(journal), privateDirectory(outDir)]);

  const target = object(await readPrivateJSON(absPath(v.target), MAX_HANDOFF_BYTES));
  exact(target, ["accountId", "workerId", "databaseId", "projectId", "registrarReference", "packageDigest"]);
  insist(typeof target.accountId === "string" && HEX32_RE.test(target.accountId) &&
    typeof target.workerId === "string" && HEX32_RE.test(target.workerId) &&
    typeof target.databaseId === "string" && UUID_RE.test(target.databaseId) &&
    typeof target.projectId === "string" && UUID_RE.test(target.projectId) &&
    typeof target.registrarReference === "string" && SECRET_REF_RE.test(target.registrarReference), "enrollment_target_invalid");
  managedDigest(target.packageDigest);

  const trust = object(await readPrivateJSON(absPath(v.trust), MAX_HANDOFF_BYTES));
  exact(trust, ["keyId", "spki"]);
  nonEmpty(trust.keyId, "enrollment_trust_invalid", 256);
  nonEmpty(trust.spki, "enrollment_trust_invalid", 8192);

  const hostPolicy = object(await readPrivateJSON(absPath(v["host-policy"]), 262_144));
  exact(hostPolicy, ["schema", "keyId", "body", "signature"]);
  const verifiedHost = object(verifyRecord(hostPolicy as unknown as SignedRecord<unknown>, trust as unknown as TrustAnchor));
  const hostId = verifiedHost.installationId;
  insist(typeof hostId === "string" && installationReference(hostId) &&
    verifiedHost.schema === "pirate.web2-runtime-binding-policy/1" &&
    object(verifiedHost.graph).installationId === hostId && object(verifiedHost.target).installationId === hostId &&
    (v["host-installation-id"] === undefined || v["host-installation-id"] === hostId), "host_identity_changed");

  insist(v["service-policy"] !== undefined || v["notice-sha256"] !== undefined, "notice_sha256_required");
  let noticeSha256: string | undefined;
  if (v["service-policy"] !== undefined) noticeSha256 = managedDigest(object(await readPrivateJSON(absPath(v["service-policy"]), MAX_HANDOFF_BYTES)).noticeSha256);
  if (v["notice-sha256"] !== undefined) {
    const provided = managedDigest(v["notice-sha256"]);
    insist(noticeSha256 === undefined || noticeSha256 === provided, "notice_sha256_mismatch");
    noticeSha256 = provided;
  }

  const wizardSource = object(await readPrivateJSON(absPath(v["wizard-plan"]), 262_144));
  const wizardPlan = wizardSource.plan !== undefined ? object(wizardSource.plan) : wizardSource;
  const parsedProfile = parseWeb2ProfileDocument(wizardPlan.profile);
  const config = validateWeb2Configuration(wizardPlan.config, parsedProfile);
  const uri = nonEmpty(wizardPlan.uri, "enrollment_plan_uri_invalid", 512);
  const pin = await preparePin(new TextEncoder().encode(canonical(config)), "application/json");
  insist(pin.uri === uri, "configuration_cid_mismatch");
  insist(config.app.origin === verifiedHost.origin &&
    (verifiedHost.preassignedCommunityKey === undefined || verifiedHost.preassignedCommunityKey === parsedProfile.communityKey) &&
    (verifiedHost.publisherCustody === undefined || object(verifiedHost.publisherCustody).publisher === config.publisher),
    "host_selection_changed");

  if (v.enrollment !== undefined) {
    const enrollment = object(await readPrivateJSON(absPath(v.enrollment), MAX_HANDOFF_BYTES));
    exact(enrollment, STEP_KEYS.enrollment);
    insist(enrollment.schema === HANDOFF_SCHEMA && enrollment.step === "enrollment", "handoff_step_mismatch");
    const b = object(enrollment.binding);
    exact(b, EXPECTED_BINDING_KEYS);
    insist(enrollment.installationId === hostId && b.hostInstallationId === hostId && b.origin === config.app.origin &&
      b.communityId === parsedProfile.communityId && b.directoryInstallationId === parsedProfile.installationId &&
      b.communityKey === parsedProfile.communityKey && b.directory === parsedProfile.directory &&
      b.chainId === parsedProfile.chainId && b.controller === config.controller && b.publisher === config.publisher &&
      b.configUri === uri && b.noticeSha256 === noticeSha256, "enrollment_handoff_mismatch");
  }

  const request = {
    deployment, journal, target,
    selection: {
      hostInstallationId: hostId, trust, hostPolicy,
      preparation: { profile: structuredClone(wizardPlan.profile), config: structuredClone(wizardPlan.config), uri, noticeSha256: noticeSha256! },
    },
  };
  const written = await createJSON(outDir, outName, request);
  return { action: "enrollment-request", path: join(outDir, written.relativePath), sha256: written.sha256,
    hostInstallationId: hostId, communityId: parsedProfile.communityId };
}

const HANDLERS: Record<string, (v: Record<string, string>) => Promise<unknown>> = {
  "dns-ready": handleDnsReady, "enrollment-ready": handleEnrollmentReady, "registration-ready": handleRegistrationReady,
  "delivery-ready": handleDeliveryReady, "health-ready": handleHealthReady, "enrollment-request": handleEnrollmentRequest,
};

export async function runHandoffCli(argv: string[]) {
  const options = Object.fromEntries(ALL_FLAGS.map((name) => [name, { type: "string" as const }]));
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true, options });
  insist(positionals.length === 1, "handoff_arguments_invalid");
  const subcommand = positionals[0]!, spec = SUBCOMMANDS[subcommand];
  insist(spec !== undefined, "handoff_subcommand_invalid");
  const seen = new Set<string>(), allowed = new Set([...spec.required, ...(spec.optional ?? [])]);
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    insist(allowed.has(token.name) && !seen.has(token.name), "handoff_arguments_invalid");
    seen.add(token.name);
  }
  insist(spec.required.every((name) => typeof values[name] === "string"), "handoff_arguments_invalid");
  return HANDLERS[subcommand]!(values as Record<string, string>);
}

function errorCode(error: unknown): string {
  if (error instanceof CommunityError && /^[a-z0-9_]{1,80}$/.test(error.code)) return error.code;
  const errno = (error as NodeJS.ErrnoException)?.code;
  if (errno === "EEXIST") return "handoff_already_exists";
  if (errno === "ENOENT") return "handoff_evidence_missing";
  if (typeof errno === "string" && errno.startsWith("ERR_PARSE_ARGS_")) return "handoff_arguments_invalid";
  const reason = error instanceof Error && typeof error.message === "string" ? error.message.trim().split(/[\s:;]/)[0] ?? "" : "";
  if (/^(?:backend|record|private_record)_[a-z0-9_]{1,64}$/.test(reason)) return reason;
  return "handoff_verification_failed";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    process.stdout.write(JSON.stringify(await runHandoffCli(process.argv.slice(2))) + "\n");
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: errorCode(error) }) + "\n");
    process.exitCode = 2;
  }
}
