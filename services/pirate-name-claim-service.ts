// Standalone pirate-operators V4 grant-only free `label.pirate` claim service.
// Uses the reviewed SharedNameRegistryV4 interface (pirate-registry a5393f1),
// enforces strict 8+ canonical labels, separates grantSigner and submitter,
// persists original claim + signed raw tx in D1 before broadcast, and reconciles
// canonical receipts via reconcileSharedClaimV4.
import { randomBytes } from "node:crypto";
import type { D1Database } from "@cloudflare/workers-types";
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
  type TransactionSerializedEIP1559,
} from "viem";
import { hashJson, jsonBody } from "../packages/community/common.ts";
import {
  claimTypedDataV4,
  prepareSharedClaimV4,
  quoteScopeClaim,
  reconcileSharedClaimV4,
  type PreparedSharedClaimV4,
  type ScopeAuthorizationV4,
  type SharedV4Timing,
  type V4ScopeProofPort,
} from "../packages/community-names/v4-claims.ts";
import {
  isCanonicalSharedLabel,
  requireNonzeroAddress,
  requireNonzeroBytes32,
  sharedNamespaceIdFor,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  sharedRegistryV4Abi,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

export interface PirateClaimSubject {
  subjectId: string;
  recipient: Address;
}

export interface PirateClaimGasConfig {
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  budgetBucket: Hex;
  budgetLimitWei: bigint;
}

export interface PirateClaimServiceConfig {
  db: D1Database;
  tld: string;
  authorization: ScopeAuthorizationV4;
  sourceOptions: () => Promise<SharedV4SourceOptions>;
  proofs: V4ScopeProofPort;
  timing: SharedV4Timing;
  gas: PirateClaimGasConfig;
  /** Separate grant signing capability (must differ from submitter). */
  signGrant: (typedData: ReturnType<typeof claimTypedDataV4>) => Promise<Hex>;
  /** Separate EIP-1559 transaction submitter capability (must differ from grantSigner). */
  submitterAddress: Address;
  signSubmitterTx: (tx: TransactionSerializableEIP1559) => Promise<TransactionSerializedEIP1559>;
  /** Optional hook after broadcast (e.g. local Anvil block settlement in tests). */
  afterBroadcast?: (txHash: Hex) => Promise<void>;
  nowMs?: () => number;
}

export interface PirateClaimQuoteView {
  schema: "pirate.v4-name-quote/1";
  tld: string;
  label: string;
  name: string;
  eligible: boolean;
  reason?: string;
  generation: string;
  initialPriceAtomic: string;
  renewalToken: Address;
  annualRenewalPriceAtomic: string;
  minFreeLabelLength: number;
  namespaceClaimsRemaining: string;
  scopeClaimsRemaining: string;
  blockNumber: string;
  blockHash: Hex;
}

export interface PirateClaimView {
  schema: "pirate.v4-name-claim/1";
  requestId: Hex;
  requestHash: Hex;
  tld: string;
  label: string;
  name: string;
  recipient: Address;
  state: "pending" | "consumed" | "expired-unconsumed";
  transactionHash?: Hex;
  receipt?: {
    tokenId: string;
    generation: string;
    expiry: string;
    annualRenewalPriceAtomic: string;
    renewalToken: Address;
    blockNumber: string;
    blockHash: Hex;
    transactionHash: Hex;
  };
  automaticReissueAllowed: false;
}

interface StoredClaimRow {
  request_id: Hex;
  namespace_id: Hex;
  community_id: Hex;
  tld: string;
  label: string;
  recipient: Address;
  subject_id: string;
  idempotency_key: string;
  source_sha256: string;
  request_hash: Hex;
  prepared_digest: Hex;
  prepared_json: string;
  max_gas_wei: string;
  created_at_ms: number;
}

interface StoredSignedTx {
  route: "direct";
  raw: TransactionSerializedEIP1559;
  hash: Hex;
  sender: Address;
  nonce: number;
}

export class PirateClaimServiceError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message = code) {
    super(message);
    this.name = "PirateClaimServiceError";
    this.code = code;
    this.status = status;
  }
}

function serializeWithBigInt(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { __bigint: v.toString() } : v));
}

function deserializeWithBigInt<T>(text: string): T {
  return JSON.parse(text, (_, v) =>
    v && typeof v === "object" && Object.keys(v).length === 1 && typeof v.__bigint === "string"
      ? BigInt(v.__bigint)
      : v,
  ) as T;
}

function mapError(error: unknown): PirateClaimServiceError {
  if (error instanceof PirateClaimServiceError) return error;
  if (error instanceof V4RegistryError) {
    switch (error.code) {
      case "label_invalid":
      case "invalid_label":
        return new PirateClaimServiceError("invalid_label", 422, error.message);
      case "name_taken":
        return new PirateClaimServiceError("name_taken", 409, error.message);
      case "name_reserved":
        return new PirateClaimServiceError("name_reserved", 409, error.message);
      case "not_free":
        return new PirateClaimServiceError("not_free", 409, error.message);
      case "budget_exhausted":
        return new PirateClaimServiceError("budget_exhausted", 409, error.message);
      case "authority_stale":
      case "stale_state":
      case "v4_claim_window_insufficient":
        return new PirateClaimServiceError("authority_stale", 503, error.message);
      default:
        return new PirateClaimServiceError(error.code, 503, error.message);
    }
  }
  return new PirateClaimServiceError("service_unavailable", 503, error instanceof Error ? error.message : String(error));
}

export class PirateNameClaimService {
  readonly config: PirateClaimServiceConfig;
  readonly namespaceId: Hex;

  constructor(config: PirateClaimServiceConfig) {
    this.config = config;
    this.namespaceId = sharedNamespaceIdFor(config.tld);
    if (config.authorization.namespaceId !== this.namespaceId) {
      throw new PirateClaimServiceError("namespace_mismatch", 500, "authorization namespaceId differs from tld");
    }
    if (config.gas.gasLimit <= 0n || config.gas.maxFeePerGas <= 0n || config.gas.maxPriorityFeePerGas > config.gas.maxFeePerGas) {
      throw new PirateClaimServiceError("invalid_gas_config", 500, "invalid EIP-1559 gas bounds");
    }
  }

  #nowMs(): number {
    return (this.config.nowMs ?? Date.now)();
  }

  async quoteLabel(label: string, recipient?: Address): Promise<PirateClaimQuoteView> {
    if (!isCanonicalSharedLabel(label, 8)) {
      throw new PirateClaimServiceError("invalid_label", 422, "eligible free .pirate label requires 8-63 canonical chars");
    }
    try {
      const opts = await this.config.sourceOptions();
      const quoted = await quoteScopeClaim(
        opts,
        { tld: this.config.tld, label, authorization: this.config.authorization },
        this.config.proofs,
      );
      const q = quoted.snapshot.quote;
      let reason: string | undefined;
      if (label.length < q.minFreeLabelLength) reason = "invalid_label";
      else if (q.status !== 0 && q.status !== 3) reason = "name_taken";
      else if (
        q.reservedFor !== "0x0000000000000000000000000000000000000000" &&
        (!recipient || getAddress(q.reservedFor) !== getAddress(recipient))
      ) {
        reason = "name_reserved";
      } else if (!q.issuanceEnabled || q.initialPrice !== 0n) reason = "not_free";
      else if (q.namespaceClaimsRemaining === 0n || q.scopeClaimsRemaining === 0n) reason = "budget_exhausted";
      return {
        schema: "pirate.v4-name-quote/1",
        tld: this.config.tld,
        label,
        name: `${label}.${this.config.tld}`,
        eligible: reason === undefined,
        ...(reason ? { reason } : {}),
        generation: q.generation.toString(),
        initialPriceAtomic: q.initialPrice.toString(),
        renewalToken: getAddress(q.renewalToken),
        annualRenewalPriceAtomic: q.annualRenewalPrice.toString(),
        minFreeLabelLength: Number(q.minFreeLabelLength),
        namespaceClaimsRemaining: q.namespaceClaimsRemaining.toString(),
        scopeClaimsRemaining: q.scopeClaimsRemaining.toString(),
        blockNumber: quoted.snapshot.block.number.toString(),
        blockHash: quoted.snapshot.block.hash,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  async #findByIdempotency(subjectId: string, idempotencyKey: string): Promise<StoredClaimRow | null> {
    return this.config.db
      .prepare("SELECT * FROM pirate_v4_claims WHERE namespace_id=? AND subject_id=? AND idempotency_key=?")
      .bind(this.namespaceId, subjectId, idempotencyKey)
      .first<StoredClaimRow>();
  }

  async #findByLabel(label: string): Promise<StoredClaimRow | null> {
    return this.config.db
      .prepare("SELECT * FROM pirate_v4_claims WHERE namespace_id=? AND label=?")
      .bind(this.namespaceId, label)
      .first<StoredClaimRow>();
  }

  async #findById(requestId: Hex): Promise<StoredClaimRow | null> {
    return this.config.db
      .prepare("SELECT * FROM pirate_v4_claims WHERE request_id=?")
      .bind(requestId)
      .first<StoredClaimRow>();
  }

  async #loadArtifacts(requestId: Hex): Promise<Record<string, string>> {
    const rows = (
      await this.config.db
        .prepare("SELECT kind, payload_json, payload_digest FROM pirate_v4_claim_artifacts WHERE request_id=?")
        .bind(requestId)
        .all<{ kind: string; payload_json: string; payload_digest: Hex }>()
    ).results;
    const map: Record<string, string> = {};
    for (const row of rows) {
      if (hashJson(JSON.parse(row.payload_json)) !== row.payload_digest) {
        throw new PirateClaimServiceError("service_unavailable", 503, "corrupt durable claim artifact");
      }
      map[row.kind] = row.payload_json;
    }
    return map;
  }

  async #persistOriginal(
    subject: PirateClaimSubject,
    idempotencyKey: string,
    selectionSha256: string,
    prepared: PreparedSharedClaimV4,
  ): Promise<StoredClaimRow> {
    const maxGasWei = this.config.gas.gasLimit * this.config.gas.maxFeePerGas;
    const envelope = { selectionSha256, prepared };
    const preparedJson = serializeWithBigInt(envelope);
    const preparedDigest = hashJson(JSON.parse(preparedJson));
    const bucket = this.config.gas.budgetBucket;
    const limitWei = this.config.gas.budgetLimitWei.toString();
    const prev = await this.config.db
      .prepare("SELECT limit_wei, reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
      .bind(bucket)
      .first<{ limit_wei: string; reserved_wei: string; revision: number }>();
    if (prev && prev.limit_wei !== limitWei) {
      throw new PirateClaimServiceError("authority_changed", 409, "budget bucket limit changed");
    }
    const used = BigInt(prev?.reserved_wei ?? "0");
    const next = used + maxGasWei;
    if (next > this.config.gas.budgetLimitWei) {
      throw new PirateClaimServiceError("budget_exhausted", 409, "sponsorship gas budget exhausted");
    }
    const nowMs = this.#nowMs();
    const stmts = [
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_claims(request_id, namespace_id, community_id, tld, label, recipient, subject_id,
            idempotency_key, source_sha256, request_hash, prepared_digest, prepared_json, max_gas_wei, created_at_ms)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          prepared.claim.requestId,
          this.namespaceId,
          prepared.claim.communityId,
          this.config.tld,
          prepared.claim.label,
          getAddress(subject.recipient),
          subject.subjectId,
          idempotencyKey,
          selectionSha256,
          prepared.requestHash,
          preparedDigest,
          preparedJson,
          maxGasWei.toString(),
          nowMs,
        ),
      ...(prev
        ? [
            this.config.db
              .prepare(
                `UPDATE pirate_v4_claim_budgets SET reserved_wei=?, revision=revision+1, last_request_id=?
                 WHERE bucket=? AND revision=? AND reserved_wei=? AND limit_wei=?`,
              )
              .bind(next.toString(), prepared.claim.requestId, bucket, prev.revision, prev.reserved_wei, limitWei),
          ]
        : [
            this.config.db
              .prepare(
                `INSERT INTO pirate_v4_claim_budgets(bucket, limit_wei, reserved_wei, revision, last_request_id)
                 VALUES(?,?,?,1,?)`,
              )
              .bind(bucket, limitWei, next.toString(), prepared.claim.requestId),
          ]),
    ];
    try {
      await this.config.db.batch(stmts);
    } catch {
      const existing = await this.#findByIdempotency(subject.subjectId, idempotencyKey);
      if (existing) {
        if (existing.label !== prepared.claim.label) {
          throw new PirateClaimServiceError("request_conflict", 409, "idempotency key bound to another label");
        }
        return existing;
      }
      const byLabel = await this.#findByLabel(prepared.claim.label);
      if (byLabel) throw new PirateClaimServiceError("name_taken", 409, "label already has an original claim");
      throw new PirateClaimServiceError("service_unavailable", 503, "failed to persist original claim");
    }
    const saved = await this.#findById(prepared.claim.requestId);
    if (!saved) throw new PirateClaimServiceError("service_unavailable", 503, "persisted claim not found");
    return saved;
  }

  async #ensureGrant(row: StoredClaimRow, prepared: PreparedSharedClaimV4): Promise<Hex> {
    const artifacts = await this.#loadArtifacts(row.request_id);
    if (artifacts.grant) return (JSON.parse(artifacts.grant) as { grantSignature: Hex }).grantSignature;
    const typedData = claimTypedDataV4(sharedRegistryV4Abi, prepared.source, prepared.claim);
    const grantSignature = await this.config.signGrant(typedData);
    const recovered = await recoverTypedDataAddress({ ...typedData, signature: grantSignature });
    if (getAddress(recovered) !== getAddress(prepared.grantSigner)) {
      throw new PirateClaimServiceError("issuer_unavailable", 503, "grant signature did not recover scope grantSigner");
    }
    if (getAddress(prepared.grantSigner) === getAddress(this.config.submitterAddress)) {
      throw new PirateClaimServiceError("v4_roles", 503, "grantSigner and submitter must be distinct");
    }
    const payload = { requestHash: prepared.requestHash, grantSigner: prepared.grantSigner, grantSignature };
    const json = JSON.stringify(payload);
    await this.config.db
      .prepare(
        `INSERT INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, created_at_ms)
         VALUES(?,'grant',?,?,?)`,
      )
      .bind(row.request_id, json, hashJson(payload), this.#nowMs())
      .run();
    return grantSignature;
  }

  async #ensureSignedTx(
    row: StoredClaimRow,
    prepared: PreparedSharedClaimV4,
    grantSignature: Hex,
    rpcUrl: string,
  ): Promise<StoredSignedTx> {
    const artifacts = await this.#loadArtifacts(row.request_id);
    if (artifacts.transaction) return JSON.parse(artifacts.transaction) as StoredSignedTx;
    if (getAddress(this.config.submitterAddress) !== getAddress(prepared.submitter)) {
      throw new PirateClaimServiceError("authority_changed", 503, "configured submitter differs from scope submitter");
    }
    const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
    const nonce = await client.getTransactionCount({ address: this.config.submitterAddress, blockTag: "pending" });
    const data = encodeFunctionData({
      abi: sharedRegistryV4Abi,
      functionName: "claimFreeName",
      args: [prepared.claim, grantSignature],
    });
    const raw = await this.config.signSubmitterTx({
      type: "eip1559",
      chainId: prepared.source.chainId,
      to: prepared.source.registry,
      nonce,
      gas: this.config.gas.gasLimit,
      maxFeePerGas: this.config.gas.maxFeePerGas,
      maxPriorityFeePerGas: this.config.gas.maxPriorityFeePerGas,
      value: 0n,
      data,
    });
    const txHash = keccak256(raw);
    const stored: StoredSignedTx = {
      route: "direct",
      raw,
      hash: txHash,
      sender: getAddress(this.config.submitterAddress),
      nonce,
    };
    const json = JSON.stringify(stored);
    // Persist the exact raw signed transaction BEFORE any broadcast.
    await this.config.db
      .prepare(
        `INSERT INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, chain_id, sender, nonce, transaction_hash, created_at_ms)
         VALUES(?,'transaction',?,?,?,?,?,?,?)`,
      )
      .bind(
        row.request_id,
        json,
        hashJson(stored),
        prepared.source.chainId,
        stored.sender.toLowerCase(),
        String(nonce),
        txHash,
        this.#nowMs(),
      )
      .run();
    return stored;
  }

  async #broadcastAndWait(row: StoredClaimRow, signedTx: StoredSignedTx, rpcUrl: string): Promise<void> {
    const artifacts = await this.#loadArtifacts(row.request_id);
    if (artifacts.broadcast) return;
    const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
    let state: "acknowledged" | "unknown" = "unknown";
    try {
      const sentHash = await client.sendRawTransaction({ serializedTransaction: signedTx.raw });
      if (sentHash.toLowerCase() !== signedTx.hash.toLowerCase()) {
        throw new PirateClaimServiceError("request_conflict", 503, "broadcast hash differed from signed tx");
      }
      state = "acknowledged";
      const receipt = await client.waitForTransactionReceipt({ hash: signedTx.hash });
      if (receipt.status !== "success") {
        throw new PirateClaimServiceError("service_unavailable", 503, "claimFreeName transaction reverted");
      }
      if (this.config.afterBroadcast) await this.config.afterBroadcast(signedTx.hash);
    } finally {
      const payload = { transactionHash: signedTx.hash, state };
      const json = JSON.stringify(payload);
      await this.config.db
        .prepare(
          `INSERT OR IGNORE INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, created_at_ms)
           VALUES(?,'broadcast',?,?,?)`,
        )
        .bind(row.request_id, json, hashJson(payload), this.#nowMs())
        .run();
    }
  }

  async claimFreeName(
    subject: PirateClaimSubject,
    input: { idempotencyKey: string; label: string },
  ): Promise<PirateClaimView> {
    if (
      typeof input.idempotencyKey !== "string" ||
      input.idempotencyKey.length < 16 ||
      input.idempotencyKey.length > 128 ||
      /[^a-zA-Z0-9_-]/.test(input.idempotencyKey)
    ) {
      throw new PirateClaimServiceError("request_conflict", 400, "invalid idempotencyKey");
    }
    if (!isCanonicalSharedLabel(input.label, 8)) {
      throw new PirateClaimServiceError("invalid_label", 422, "eligible free .pirate label requires 8-63 canonical chars");
    }
    const recipient = requireNonzeroAddress(subject.recipient, "invalid_address");
    const existing = await this.#findByIdempotency(subject.subjectId, input.idempotencyKey);
    if (existing) {
      if (existing.label !== input.label || getAddress(existing.recipient) !== recipient) {
        throw new PirateClaimServiceError("request_conflict", 409, "idempotencyKey already bound to another claim");
      }
      return this.reconcileClaim(existing.request_id, subject.subjectId);
    }
    const slot = await this.#findByLabel(input.label);
    if (slot) throw new PirateClaimServiceError("name_taken", 409, "label already claimed in durable journal");

    try {
      const opts = await this.config.sourceOptions();
      const quoted = await quoteScopeClaim(
        opts,
        { tld: this.config.tld, label: input.label, authorization: this.config.authorization },
        this.config.proofs,
      );
      const requestId = `0x${randomBytes(32).toString("hex")}` as Hex;
      const prepared = prepareSharedClaimV4(
        sharedRegistryV4Abi,
        quoted.preparationSource,
        quoted.snapshot,
        quoted.authorization,
        { requestId, label: input.label, recipient },
        quoted.observedAt,
        this.config.timing,
      );
      const row = await this.#persistOriginal(
        { subjectId: subject.subjectId, recipient },
        input.idempotencyKey,
        quoted.selectionSha256,
        prepared,
      );
      const grantSignature = await this.#ensureGrant(row, prepared);
      const signedTx = await this.#ensureSignedTx(row, prepared, grantSignature, opts.rpcUrl);
      await this.#broadcastAndWait(row, signedTx, opts.rpcUrl);
      return await this.reconcileClaim(row.request_id, subject.subjectId);
    } catch (error) {
      throw mapError(error);
    }
  }

  async reconcileClaim(requestId: Hex, subjectId?: string): Promise<PirateClaimView> {
    requireNonzeroBytes32(requestId, "request_conflict");
    const row = await this.#findById(requestId);
    if (!row || (subjectId !== undefined && row.subject_id !== subjectId)) {
      throw new PirateClaimServiceError("not_found", 404, "claim request not found");
    }
    try {
      const envelope = deserializeWithBigInt<{ selectionSha256: string; prepared: PreparedSharedClaimV4 }>(
        row.prepared_json,
      );
      const artifacts = await this.#loadArtifacts(row.request_id);
      const signed = artifacts.transaction ? (JSON.parse(artifacts.transaction) as StoredSignedTx) : undefined;
      const opts = await this.config.sourceOptions();
      const result = await reconcileSharedClaimV4(opts, {
        selectionSha256: envelope.selectionSha256,
        prepared: envelope.prepared,
        ...(signed ? { signed } : {}),
      });
      const obsJson = serializeWithBigInt(result);
      const obsDigest = hashJson(JSON.parse(obsJson));
      await this.config.db
        .prepare(
          `INSERT OR IGNORE INTO pirate_v4_claim_observations(request_id, observation_digest, state, observation_json, created_at_ms)
           VALUES(?,?,?,?,?)`,
        )
        .bind(row.request_id, obsDigest, result.state, obsJson, this.#nowMs())
        .run();
      return {
        schema: "pirate.v4-name-claim/1",
        requestId: row.request_id,
        requestHash: row.request_hash,
        tld: row.tld,
        label: row.label,
        name: `${row.label}.${row.tld}`,
        recipient: getAddress(row.recipient),
        state: result.state,
        ...(signed ? { transactionHash: signed.hash } : {}),
        ...(result.state === "consumed"
          ? {
              receipt: {
                tokenId: result.original.tokenId.toString(),
                generation: result.original.generation.toString(),
                expiry: result.original.expiry.toString(),
                annualRenewalPriceAtomic: result.original.annualRenewalPrice.toString(),
                renewalToken: result.original.renewalToken,
                blockNumber: result.claimBlock.number.toString(),
                blockHash: result.claimBlock.hash,
                transactionHash: result.transactionHash,
              },
            }
          : {}),
        automaticReissueAllowed: false,
      };
    } catch (error) {
      throw mapError(error);
    }
  }
}

export interface PirateClaimHttpPorts {
  service: PirateNameClaimService;
  authenticate: (request: Request) => Promise<PirateClaimSubject | null>;
}

/** HTTP handler for the standalone V4 `.pirate` claim service. */
export async function pirateNameClaimApi(request: Request, ports: PirateClaimHttpPorts): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/api/pirate-names/quote" && path !== "/api/pirate-names/claims" && !path.startsWith("/api/pirate-names/claims/")) {
    return null;
  }
  const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });
  try {
    if (path === "/api/pirate-names/quote") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      const label = url.searchParams.get("label") ?? "";
      const subject = await ports.authenticate(request);
      const quote = await ports.service.quoteLabel(label, subject?.recipient);
      return reply(quote, 200);
    }
    const subject = await ports.authenticate(request);
    if (!subject) return reply({ error: "unauthorized" }, 401);
    if (path === "/api/pirate-names/claims") {
      if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
      const body = (await jsonBody(request, 4096)) as Record<string, unknown>;
      const keys = Object.keys(body);
      if (keys.length !== 2 || !keys.includes("idempotencyKey") || !keys.includes("label")) {
        throw new PirateClaimServiceError("request_conflict", 400, "expected exactly idempotencyKey and label");
      }
      const view = await ports.service.claimFreeName(subject, {
        idempotencyKey: String(body.idempotencyKey ?? ""),
        label: String(body.label ?? ""),
      });
      return reply(view, 200);
    }
    const match = /^\/api\/pirate-names\/claims\/(0x[0-9a-f]{64})(?:\/(reconcile))?$/.exec(path);
    if (!match) return reply({ error: "not_found" }, 404);
    const requestId = match[1] as Hex;
    const isReconcile = match[2] === "reconcile";
    if ((isReconcile && request.method !== "POST") || (!isReconcile && request.method !== "GET")) {
      return reply({ error: "method_not_allowed" }, 405);
    }
    const view = await ports.service.reconcileClaim(requestId, subject.subjectId);
    return reply(view, 200);
  } catch (error) {
    const mapped = mapError(error);
    return reply({ error: mapped.code, message: mapped.message }, mapped.status);
  }
}
