import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { bytes32, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";
import { managedDigest } from "../packages/release/managed-publishing-admission.ts";
import { assertManagedInfisicalLifetime, preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import { loadManagedWeb2Package } from "./managed-web2-operations.ts";

interface Request {
  operation: string;
  config: string;
  commitment: string;
  projectId: string;
  signer?: string;
  /** Where the login and the secrets are. Omitted means the default site and environment. */
  siteUrl?: string;
  environment?: string;
  /** The reviewed reservation and evidence of a recovery action that changes something. */
  reservation?: string;
  evidence?: string;
  /** The state folder and receipt digest of a verified script-only Worker update. */
  workerUpdateState?: string;
  workerUpdateReceipt?: string;
}

interface Locator {
  projectId: string;
  environment: string;
  secretPath: string;
  secretName: string;
  includeImports: false;
  expandSecretReferences: false;
}

export interface MachinePorts {
  now(): number;
  /** Log in at the one checked site. */
  login(siteUrl: string): Promise<{
    check(deadline: number): void;
    read(locator: Locator): Promise<string>;
  }>;
  verify(url: string, options: RequestInit): Promise<Response>;
  dispatch(request: Request, env: Record<string, string>): Promise<string>;
}

const existing = "machine_existing_operation_required";
const changed = "machine_target_changed";
const unverified = "machine_account_unverified";
const unavailable = "machine_custody_unavailable";
const approval = "machine_approval_required";
const unknown = "machine_outcome_unknown";
const expired = "machine_deadline_elapsed";
/** The refusals of attach and health that only waiting clears: the safe block is
 * behind the registration, or it is too old. Both steps may be repeated. */
const unsettled = ["managed_registration_not_safe", "managed_canonical_unavailable"];
/** The clock of this computer is behind the chain. Waiting does not clear it. */
const clockBehind = "install_clock_behind_chain";
/** What attach and health say under its own name. */
const named = [...unsettled, clockBehind];
const settles = (operation: string) => ["attach", "health", "attach-health"].includes(operation);
const id = /^[a-f0-9]{32}(?![\s\S])/;

/** Song recovery runs its own command. The two reading actions take no reviewed
 * values, and the two changing actions take exactly the reviewed pair. */
const recovery: ReadonlyMap<string, { changes: boolean }> = new Map([
  ["recognition-inspect", { changes: false }], ["recognition-readback", { changes: false }],
  ["recognition-resolve", { changes: true }], ["recognition-adopt", { changes: true }],
]);
/** Fixed refusal codes of the recovery command. The runbook explains each one. */
const refusal = /^(?:recognition|install)_[a-z0-9_]{1,80}(?![\s\S])/;

function operationAllowed(action: unknown): asserts action is string {
  // Creation requires a separate authorization. Only the install CLI opens the signer.
  insist(typeof action === "string" &&
    (["recover", "init", "seal", "init-seal", "attach", "health", "attach-health"].includes(action) || recovery.has(action)), existing);
}

const seals = (operation: string) => operation === "seal" || operation === "init-seal";
/** Two operations in one process still need both approvals. */
const approvedParts = (operation: string) => operation === "init-seal" ? ["init", "seal"] :
  operation === "attach-health" ? ["attach", "health"] : [operation];

function reviewedValues({ operation, reservation, evidence }: Request) {
  if (recovery.get(operation)?.changes) {
    managedDigest(reservation);
    managedDigest(evidence);
  } else insist(reservation === undefined && evidence === undefined, changed);
}

/** The pair as it appears in the target digest and in the approval. */
const reviewed = ({ operation, reservation, evidence }: Request) =>
  recovery.get(operation)?.changes ? { reservation, evidence } : {};

/** Both values or neither. They select the receipt that managed-install-cloud.ts
 * accepts, so they belong to the reviewed target. Without an update the target
 * digest is the same as before. */
async function reviewedUpdate({ workerUpdateState: state, workerUpdateReceipt: receipt }: Request) {
  if (state === undefined && receipt === undefined) return {};
  insist(state?.startsWith("/") && (await realpath(state)) === state &&
    receipt && /^[a-f0-9]{64}(?![\s\S])/.test(receipt), changed);
  return { workerUpdateState: state, workerUpdateReceipt: receipt };
}

/** The recovery command prints one flat object of codes, digests, times and
 * flags. Only the fields named here, in these forms, are passed on. */
const word = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_]{0,95}(?![\s\S])/.test(value);
const digest = (value: unknown) => typeof value === "string" && /^0x[a-f0-9]{64}(?![\s\S])/.test(value);
const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const orNull = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value);
const reported: Record<string, (value: unknown) => boolean> = {
  status: word, reason: word, finding: word, recordingState: word,
  reservationId: orNull(digest), communityId: orNull(digest), operationId: orNull(digest), evidenceSha256: digest, releaseSha256: digest, dispositionSha256: digest,
  inspectedAt: whole, ranAt: whole, recordedAt: orNull(whole), lastSentAt: orNull(whole), answerStatus: orNull(whole),
  alreadyResolved: value => typeof value === "boolean", alreadyAdopted: value => typeof value === "boolean",
};

async function protectedStep<T>(code: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch {
    throw new CommunityError(code, 409);
  }
}

/** Machine login returns the project as workspace, other SDK shapes as workspaceId.
 * Require at least one, and every one present must name the requested project. */
export function requireSecretMatch(received: object, locator: Locator) {
  const item = received as Record<string, unknown>;
  const projects = ["workspaceId", "workspace"].filter(key => key in item);
  insist(item.secretKey === locator.secretName && item.environment === locator.environment &&
    item.secretPath === locator.secretPath && projects.length > 0 &&
    projects.every(key => item[key] === locator.projectId) &&
    !item.secretValueHidden, unavailable);
}

async function targetFor(request: Request) {
  const { operation, projectId, config, commitment } = request;
  insist(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/.test(projectId), changed);
  insist((await realpath(config)) === config, changed);
  const input = object(await readPrivateJSON(config));
  insist(hashJson(input) === bytes32(commitment), changed);
  const { accountId, cloudTokenId, bootstrapTokenId, packageDir } = input;
  insist(typeof accountId === "string" && id.test(accountId) &&
    typeof cloudTokenId === "string" && id.test(cloudTokenId) &&
    typeof bootstrapTokenId === "string" && id.test(bootstrapTokenId) && bootstrapTokenId !== cloudTokenId &&
    typeof packageDir === "string" && (await realpath(packageDir)) === packageDir, changed);
  const profileHash = bytes32(input.profileHash);
  const loaded = await loadManagedWeb2Package(packageDir, profileHash);
  const { prefix, identity } = loaded.profile;
  const bindingDigest = bytes32(object(input.custody).bindingDigest);
  insist(prefix === identity.prefix && identity.packageProfile === "managed-web2" &&
    hashJson(loaded.recognition.binding) === bindingDigest, changed);
  // A changing recovery action is approved for one reservation and its evidence.
  // reviewedValues() leaves both absent for every other action.
  const update = await reviewedUpdate(request);
  const digestFor = (part: string) =>
    hashJson({accountId, prefix, profileHash, packageDir, bindingDigest, operation: part, ...reviewed(request), ...update});
  return { accountId, cloudTokenId, prefix, targetDigest: digestFor(operation), digestFor, update };
}

export async function launchManagedMachine(request: Request, ports: MachinePorts) {
  const { projectId, operation, commitment } = request;
  operationAllowed(operation);
  if (seals(operation)) {
    const signer = request.signer;
    insist(signer && (await protectedStep(changed, () => realpath(signer))) === signer, changed);
  } else insist(request.signer === undefined, changed);
  await protectedStep(changed, async () => reviewedValues(request));
  const { siteUrl, environment } = await protectedStep(changed, async () => infisicalTarget(request.siteUrl, request.environment));
  const { accountId, cloudTokenId, prefix, targetDigest, digestFor, update } = await protectedStep(changed, () => targetFor(request));
  const session = await protectedStep(unavailable, () => ports.login(siteUrl));
  const start = ports.now(), deadline = start + 900_000;
  function check() {
    const now = ports.now();
    insist(now >= start && now < deadline, expired);
    try {
      session.check(deadline);
    } catch {
      throw new CommunityError(unavailable, 409);
    }
  }
  async function read(secretName: string) {
    check();
    return protectedStep(unavailable, async () => {
      const value = await session.read({
        projectId, environment, secretPath: "/services/" + prefix + "/automation",
        secretName, includeImports: false, expandSecretReferences: false,
      });
      insist(typeof value === "string" && value.length > 0 && value.length <= 16384 &&
        value.trim() === value && !/[\x00-\x1f]/.test(value), unavailable);
      return value;
    });
  }

  // An administrator records the reviewed scope in a read-only installation folder.
  // The verification endpoint only attests identity and lifetime.
  for (const part of approvedParts(operation)) {
    const review = await read("MANAGED_ACCESS_APPROVAL_" + part.toUpperCase().replaceAll("-", "_"));
    await protectedStep(approval, async () => {
      const grant = object(JSON.parse(review));
      const pair = Object.entries(reviewed(request));
      exact(grant, ["scope", "commitment", "targetDigest", "projectId", "cloudTokenId", "validUntilMs", ...pair.map(([key]) => key)]);
      insist(pair.every(([key, value]) => grant[key] === value), approval);
      insist(grant.scope === "existing-only" && grant.commitment === commitment &&
        grant.targetDigest === digestFor(part) && grant.projectId === projectId && grant.cloudTokenId === cloudTokenId &&
        typeof grant.validUntilMs === "number" && Number.isSafeInteger(grant.validUntilMs) &&
        grant.validUntilMs > deadline + 30000, approval);
    });
  }

  const auth = await read("CLOUDFLARE_API_TOKEN");
  check();
  await protectedStep(unverified, async () => {
    const response = await ports.verify("https://api.cloudflare.com/client/v4/accounts/" + accountId + "/tokens/verify", {
      method: "GET", headers: { authorization: "Bearer " + auth, accept: "application/json" },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
    });
    insist(response.status === 200 && !response.redirected, unverified);
    const body = object(await response.json()), item = object(body.result);
    insist(body.success === true && Array.isArray(body.errors) && !body.errors.length &&
      item.status === "active" && item.id === cloudTokenId &&
      (item.not_before === undefined || item.not_before === null || (typeof item.not_before === "string" && Date.parse(item.not_before) <= ports.now())) &&
      typeof item.expires_on === "string" && Date.parse(item.expires_on) > deadline + 30000, unverified);
  });

  const env: Record<string, string> = {
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CLOUDFLARE_API_TOKEN: auth,
    PIRATE_M4_OPERATION: operation,
    PIRATE_M4_SCOPE: "existing-only",
    PIRATE_M4_TARGET_DIGEST: targetDigest,
    PIRATE_M4_TOKEN_ID: cloudTokenId,
    PIRATE_M4_DEADLINE_MS: String(deadline),
    ...(update.workerUpdateState && update.workerUpdateReceipt ? {
      PIRATE_MANAGED_WORKER_UPDATE_STATE: update.workerUpdateState,
      PIRATE_MANAGED_WORKER_UPDATE_RECEIPT: update.workerUpdateReceipt,
    } : {}),
  };
  // Every existing M3b operation runs inspect(): check() reads catalog membership
  // and stack() authenticates encrypted Alchemy state. Neither role is a signer.
  for (const key of ["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"]) {
    env[key] = await read(key);
  }
  check();
  const song = recovery.get(operation);
  if (song) {
    const report = await protectedStep(unknown, async () => {
      const value = object(JSON.parse(await ports.dispatch(request, env)));
      if ("error" in value) {
        exact(value, ["error"]);
        insist(typeof value.error === "string" && refusal.test(value.error), unknown);
        return value;
      }
      const { action, ...fields } = value;
      insist(action === operation && (song.changes ? "ranAt" in fields && fields.reservationId === request.reservation :
        "inspectedAt" in fields && "status" in fields), unknown);
      insist(Object.entries(fields).every(([key, item]) => Object.hasOwn(reported, key) && reported[key]!(item)), unknown);
      return fields;
    });
    if ("error" in report) throw new CommunityError(String(report.error), 409);
    return { action: operation, commitment, targetDigest, ...report };
  }
  const result = await protectedStep(unknown, async () => {
    const receipt = object(JSON.parse(await ports.dispatch(request, env)));
    if (settles(operation) && named.includes(receipt.error as string)) {
      exact(receipt, ["error"]);
      return receipt.error as string;
    }
    const sealing = seals(operation);
    exact(receipt, sealing ? ["action", "commitment", "sealDigest"] : ["action", "commitment"]);
    insist(receipt.action === operation && receipt.commitment === commitment, unknown);
    return { action: operation, commitment, targetDigest, ...(sealing ? { sealDigest: managedDigest(receipt.sealDigest) } : {}) };
  });
  if (typeof result === "string") throw new CommunityError(result, result === clockBehind ? 409 : 503);
  return result;
}

async function main() {
  process.umask(0o077);
  const { values } = parseArgs({ options: {
    action: { type: "string" }, config: { type: "string" },
    signer: { type: "string" }, commitment: { type: "string" }, project: { type: "string" },
    reservation: { type: "string" }, evidence: { type: "string" },
    "infisical-url": { type: "string" }, "infisical-environment": { type: "string" },
  }});
  const { action, config, commitment, project } = values;
  operationAllowed(action);
  insist(config && commitment && project, changed);
  const song = recovery.has(action);
  const cli = fileURLToPath(new URL(song ? "./recognition-recovery-cli.ts" : "./managed-install-cli.ts", import.meta.url));
  insist((await realpath(cli)) === cli, changed);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const credentials = process.env;
  return launchManagedMachine({ operation: action, config, commitment, projectId: project, signer: values.signer,
    siteUrl: values["infisical-url"], environment: values["infisical-environment"],
    reservation: values.reservation, evidence: values.evidence,
    workerUpdateState: credentials.PIRATE_MANAGED_WORKER_UPDATE_STATE,
    workerUpdateReceipt: credentials.PIRATE_MANAGED_WORKER_UPDATE_RECEIPT }, {
    now: Date.now,
    async login(siteUrl) {
      const sdk = await preflightManagedInfisicalGate({ env: {
        INFISICAL_AUTH_MODE: "machine",
        INFISICAL_SITE_URL: siteUrl,
        INFISICAL_CLIENT_ID: credentials.INFISICAL_CLIENT_ID,
        INFISICAL_CLIENT_SECRET: credentials.INFISICAL_CLIENT_SECRET,
      }});
      return {
        check(end) { assertManagedInfisicalLifetime(sdk, end); },
        async read(locator) {
          const item = await sdk.secrets().getSecret(locator);
          requireSecretMatch(item, locator);
          return item.secretValue;
        },
      };
    },
    verify: (url, options) => fetch(url, options),
    async dispatch(req, env) {
      const timeout = Number(env.PIRATE_M4_DEADLINE_MS) - Date.now();
      insist(timeout > 0 && timeout <= 900000, expired);
      const result = await promisify(execFile)(process.execPath,
        [cli, "--action", req.operation, "--config", req.config, "--commitment", req.commitment,
          ...(req.signer ? ["--signer", req.signer] : []),
          ...(req.reservation && req.evidence ? ["--reservation", req.reservation, "--evidence", req.evidence] : [])],
        { cwd: root, env: { ...env, PATH: "/usr/bin:/bin",
          ...(credentials.TMPDIR?.trim() ? { TMPDIR: credentials.TMPDIR } : {}) },
          timeout, maxBuffer: 16384 }).catch(error => {
        // A recovery refusal is one fixed code. A killed child has no exit code
        // and stays unknown, as does every other failure.
        if (song && typeof error.code === "number" && !error.signal && !error.stdout) return { stdout: String(error.stderr), stderr: "" };
        const said = String(error.stderr).trim().split("\n").at(-1);
        if (settles(req.operation) && error.code === 1 && !error.signal && !error.stdout && said &&
          named.some(code => said === JSON.stringify({ error: code }))) return { stdout: said, stderr: "" };
        throw error;
      });
      insist(!result.stderr, unknown);
      return result.stdout;
    },
  });
}

if (import.meta.main) {
  main().then(receipt => process.stdout.write(JSON.stringify(receipt) + "\n")).catch(error => {
    const codes = [existing, changed, unverified, unavailable, approval, unknown, expired, ...named];
    const code = error instanceof CommunityError && (codes.includes(error.code) || refusal.test(error.code)) ? error.code : changed;
    process.stderr.write(JSON.stringify({error: code}) + "\n");
    process.exitCode = 1;
  });
}
