import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Hex } from "viem";
import { canonical, bytes32, CommunityError, hashText, insist } from "../../packages/community/common.ts";
import {
  addPin,
  preparePin,
  reconcilePin,
  type IpfsTransport,
  type PinIntent,
} from "../../packages/community/ipfs.ts";
import { holdsPin } from "../../packages/community/pin-missing.ts";
import { openSqliteD1 } from "./d1-sqlite.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { pinBucketSchema, recordPinBucket, type CommunityMediaStorage } from "./community-media-storage.ts";
import { waitForKeyService } from "./managed-key-channel.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";

const SCHEMA = `
${pinBucketSchema}
CREATE TABLE IF NOT EXISTS setup_pin_installation (
  id INTEGER PRIMARY KEY CHECK(id=1), installation_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS setup_pins (
  operation_id TEXT PRIMARY KEY,
  uri TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  generation INTEGER,
  state TEXT NOT NULL CHECK(state IN ('prepared','running','uncertain','confirmed')),
  provider_receipt_json TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL
);
`;

interface SetupPinRow {
  operation_id: string;
  uri: string;
  sha256: string;
  byte_length: number;
  generation: number | null;
  state: "prepared" | "running" | "uncertain" | "confirmed";
  provider_receipt_json: string | null;
  result_json: string | null;
}

/** Durable host-owned setup configuration pin state. The operation id is the
 * enrollment plan commitment supplied by the paired Wizard. Generation is fixed
 * only when the first dispatch is claimed, which needs the token in hand: until
 * then nothing was sent and a repeat may send. A definite provider refusal, or
 * an in-doubt upload that storage confirms is missing, resets to prepared so a
 * repeat sends again with the active key; an already-held file reconciles
 * without a second add. */
export async function openWeb2ConfigurationPins(input: {
  stateRoot: string;
  vault: CommunityMediaStorage;
  lease: OperationLease;
  installationId: string;
  send?: IpfsTransport;
}) {
  await input.lease.assertHeld();
  assert.equal(input.installationId, input.lease.installationId);
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "web2-configuration-pins");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch((error: { code?: string }) => {
    if (error?.code !== "EEXIST") throw error;
  });
  await privateDirectory(directory);
  const db = openSqliteD1(join(directory, "configuration-pins.sqlite"));
  try {
    for (const statement of SCHEMA.split(";").map((part) => part.trim()).filter(Boolean)) await db.exec(statement);
    await db.prepare("INSERT INTO setup_pin_installation VALUES(1,?) ON CONFLICT DO NOTHING").bind(input.installationId).run();
    assert.equal(await db.prepare("SELECT installation_id FROM setup_pin_installation WHERE id=1").first("installation_id"), input.installationId);
    await input.vault.learnBuckets(db, "setup_pins");
  } catch (error) {
    db.close();
    throw error;
  }
  const send = input.send ?? ((request: Request) => fetch(request));
  const inFlight = new Set<Hex>();
  let closed = false;
  const load = async (operationId: Hex) =>
    db.prepare("SELECT * FROM setup_pins WHERE operation_id=?").bind(operationId).first<SetupPinRow>();
  const remember = async (generation: number, token: string) =>
    db.prepare(recordPinBucket).bind(generation, await input.vault.journalBucket(generation, token, true)).run();
  const api = {
    async pin(value: { operationId: Hex; uri: string; bytes: Uint8Array; sha256: Hex; checkBeforeAdd?: boolean }) {
      await input.lease.assertHeld();
      assert(!closed, "web2_configuration_pin_closed");
      bytes32(value.operationId);
      const computed = await preparePin(value.bytes, "application/json"),
        intent: PinIntent = {
          uri: computed.uri,
          sha256: value.sha256,
          byteLength: value.bytes.length,
          mediaType: "application/json",
        };
      insist(computed.uri === value.uri && computed.sha256 === value.sha256, "web2_configuration_pin_input_changed", 409);
      let row = await load(value.operationId);
      const existedPrepared = row?.state === "prepared";
      if (!row) {
        await db.prepare(
          "INSERT INTO setup_pins(operation_id,uri,sha256,byte_length,generation,state,created_at) VALUES(?,?,?,?,NULL,'prepared',?)",
        ).bind(value.operationId, intent.uri, intent.sha256, intent.byteLength, Date.now()).run();
        row = (await load(value.operationId))!;
      }
      insist(
        row.uri === intent.uri && row.sha256 === intent.sha256 && row.byte_length === intent.byteLength,
        "web2_configuration_pin_original_changed",
        409,
      );
      const probe = (gen: number, rebind = false) => waitForKeyService(
        () => input.vault.useToken(async (token) => {
          const found = await holdsPin(intent.uri.slice(7), token, send);
          if (rebind && found === "held") await remember(gen, token);
          return found;
        }, gen),
        () => false,
      );
      const reset = async (fromState: SetupPinRow["state"], fromGeneration: number) => {
        await db.prepare(
          "UPDATE setup_pins SET state='prepared',generation=NULL,provider_receipt_json=NULL,result_json=NULL WHERE operation_id=? AND state=? AND generation=?",
        ).bind(value.operationId, fromState, fromGeneration).run();
        row = (await load(value.operationId))!;
      };
      const inDoubt =
        row.generation !== null &&
        !row.result_json &&
        (row.state === "uncertain" || (row.state === "running" && !inFlight.has(value.operationId)));
      const confirmed = row.state === "confirmed" && Boolean(row.result_json);
      if ((confirmed || inDoubt) && row.generation !== null) {
        const active = await input.vault.activeGeneration();
        insist(active !== null, "community_storage_access_unconfirmed", 503);
        if (row.generation !== active) {
          const found = await probe(active, true);
          insist(found !== "unavailable", "community_storage_access_unconfirmed", 503);
          if (found === "held") {
            await db.prepare(
              "UPDATE setup_pins SET generation=? WHERE operation_id=? AND state=? AND generation=?",
            ).bind(active, value.operationId, row.state, row.generation).run();
            row = (await load(value.operationId))!;
          } else {
            await reset(row.state, row.generation);
          }
        } else if (inDoubt) {
          if (pinRefusalStatus(row.provider_receipt_json) !== null) {
            await reset(row.state, row.generation);
          } else {
            const found = await probe(row.generation);
            insist(found !== "unavailable", "community_storage_access_unconfirmed", 503);
            if (found === "missing") await reset(row.state, row.generation);
          }
        }
      }
      if (row.state === "confirmed" && row.result_json) {
        const generation = row.generation;
        insist(generation !== null, "web2_configuration_pin_generation_missing", 503);
        try {
          await waitForKeyService(
            () => input.vault.useToken((token) => reconcilePin(intent, token, send), generation),
            () => false,
          );
          return;
        } catch (error) {
          const publicOnly = error instanceof CommunityError && error.code === "public_ipfs_unavailable";
          const missing = !publicOnly && (await probe(generation).catch(() => "unavailable" as const)) === "missing";
          if (missing) {
            await reset("confirmed", generation);
          } else if (error instanceof CommunityError) {
            throw error;
          } else {
            throw new CommunityError("web2_configuration_pin_uncertain", 503);
          }
        }
      }
      if (row.state === "prepared" && (value.checkBeforeAdd || existedPrepared)) {
        const active = await input.vault.activeGeneration();
        insist(active !== null, "community_storage_access_unconfirmed", 503);
        const found = await probe(active, true);
        insist(found !== "unavailable", "community_storage_access_unconfirmed", 503);
        if (found === "held") {
          let pin: Awaited<ReturnType<typeof reconcilePin>>;
          try {
            pin = await waitForKeyService(
              () => input.vault.useToken((token) => reconcilePin(intent, token, send), active),
              () => false,
            );
          } catch (error) {
            if (error instanceof CommunityError) throw error;
            throw new CommunityError("web2_configuration_pin_uncertain", 503);
          }
          await db.prepare(
            "UPDATE setup_pins SET state='confirmed',generation=?,result_json=? WHERE operation_id=? AND state='prepared'",
          ).bind(active, canonical(pin), value.operationId).run();
          const saved = await load(value.operationId);
          insist(saved?.state === "confirmed" && saved.result_json, "web2_configuration_pin_result_uncommitted", 503);
          return;
        }
      }
      let generation = row.generation, claimed = false;
      const firstDispatch = row.state === "prepared";
      if (firstDispatch) {
        const active = await input.vault.status();
        insist(active?.observation.outcome === "ok", "community_storage_access_unconfirmed", 503);
        generation = active.generation;
      }
      const claim = async (token: string) => {
        const rows = await db.batch([
          db.prepare(
            "UPDATE setup_pins SET state='running',generation=?,provider_receipt_json=NULL WHERE operation_id=? AND state='prepared' RETURNING operation_id",
          ).bind(generation, value.operationId),
          db.prepare(recordPinBucket).bind(used, await input.vault.journalBucket(used, token, true)),
        ]);
        insist(rows[0]!.results.length === 1, "web2_configuration_pin_dispatch_changed", 409);
        claimed = true;
        inFlight.add(value.operationId);
      };
      insist(generation !== null, "web2_configuration_pin_generation_missing", 503);
      const used = generation;
      let addStatus: number | undefined;
      try {
        const pin = await waitForKeyService(() => input.vault.useToken(async (token) => {
          if (firstDispatch) {
            await claim(token);
            return await addPin(intent, value.bytes, token, async (receipt) => {
              addStatus = receipt.status;
              const thin = canonical({
                status: receipt.status,
                bodySha256: receipt.bodySha256,
              });
              await db.prepare(
                "UPDATE setup_pins SET provider_receipt_json=? WHERE operation_id=? AND provider_receipt_json IS NULL",
              ).bind(thin, value.operationId).run();
              const retained = await db.prepare("SELECT provider_receipt_json FROM setup_pins WHERE operation_id=?")
                .bind(value.operationId).first<{ provider_receipt_json: string }>();
              insist(retained?.provider_receipt_json === thin, "web2_configuration_pin_receipt_changed", 409);
            }, send);
          }
          return await reconcilePin(intent, token, send);
        }, used), () => claimed);
        await db.prepare(
          "UPDATE setup_pins SET state='confirmed',result_json=? WHERE operation_id=? AND state IN ('running','uncertain')",
        ).bind(canonical(pin), value.operationId).run();
        const saved = await load(value.operationId);
        insist(saved?.state === "confirmed" && saved.result_json, "web2_configuration_pin_result_uncommitted", 503);
      } catch (error) {
        // Another call may own the dispatch that this one lost.
        if (claimed || (!firstDispatch && !inFlight.has(value.operationId))) await db.prepare(
          "UPDATE setup_pins SET state='uncertain' WHERE operation_id=? AND state='running'",
        ).bind(value.operationId).run();
        if (error instanceof CommunityError && error.code === "pin_provider_unavailable" && addStatus !== undefined) {
          throw new CommunityError(error.code, error.status, { status: addStatus });
        }
        throw error;
      } finally {
        if (claimed) inFlight.delete(value.operationId);
      }
    },
    /** Checks and if missing uploads a configuration document using a candidate
     * token without mutating setup_pins. Call commitGeneration once the new
     * storage generation has been committed in the vault. */
    async stageWithToken(
      value: { operationId: Hex; uri: string; bytes: Uint8Array; sha256: Hex },
      token: string,
    ): Promise<Awaited<ReturnType<typeof reconcilePin>>> {
      await input.lease.assertHeld();
      assert(!closed, "web2_configuration_pin_closed");
      bytes32(value.operationId);
      const computed = await preparePin(value.bytes, "application/json"),
        intent: PinIntent = {
          uri: computed.uri,
          sha256: value.sha256,
          byteLength: value.bytes.length,
          mediaType: "application/json",
        };
      insist(computed.uri === value.uri && computed.sha256 === value.sha256, "web2_configuration_pin_input_changed", 409);
      const existing = await load(value.operationId);
      if (existing) {
        insist(
          existing.uri === intent.uri && existing.sha256 === intent.sha256 && existing.byte_length === intent.byteLength,
          "web2_configuration_pin_original_changed",
          409,
        );
      }
      const found = await holdsPin(intent.uri.slice(7), token, send);
      insist(found !== "unavailable", "community_storage_access_unconfirmed", 503);
      let addStatus: number | undefined;
      try {
        if (found === "held") return await reconcilePin(intent, token, send);
        return await addPin(intent, value.bytes, token, async (receipt) => {
          addStatus = receipt.status;
        }, send);
      } catch (error) {
        if (error instanceof CommunityError) {
          if (error.code === "pin_provider_unavailable" && addStatus !== undefined) {
            throw new CommunityError(error.code, error.status, { status: addStatus });
          }
          throw error;
        }
        throw new CommunityError("web2_configuration_pin_uncertain", 503);
      }
    },
    /** Records staged and confirmed configuration files under the newly committed
     * storage generation without repeating any provider call. */
    async commitGeneration(
      entries: ReadonlyArray<{
        operationId: Hex;
        uri: string;
        bytes: Uint8Array;
        sha256: Hex;
        result: Awaited<ReturnType<typeof reconcilePin>>;
      }>,
      generation: number,
    ) {
      await input.lease.assertHeld();
      assert(!closed, "web2_configuration_pin_closed");
      insist(Number.isSafeInteger(generation) && generation > 0, "web2_configuration_pin_generation_missing", 503);
      if (entries.length) await input.vault.useToken((token) => remember(generation, token), generation);
      for (const entry of entries) {
        bytes32(entry.operationId);
        const existing = await load(entry.operationId);
        if (!existing) {
          await db.prepare(
            "INSERT INTO setup_pins(operation_id,uri,sha256,byte_length,generation,state,provider_receipt_json,result_json,created_at) VALUES(?,?,?,?,?,'confirmed',NULL,?,?)",
          ).bind(entry.operationId, entry.uri, entry.sha256, entry.bytes.length, generation, canonical(entry.result), Date.now()).run();
        } else {
          insist(
            existing.uri === entry.uri && existing.sha256 === entry.sha256 && existing.byte_length === entry.bytes.length,
            "web2_configuration_pin_original_changed",
            409,
          );
          await db.prepare(
            "UPDATE setup_pins SET state='confirmed',generation=?,provider_receipt_json=NULL,result_json=? WHERE operation_id=?",
          ).bind(generation, canonical(entry.result), entry.operationId).run();
        }
      }
    },
    /** Local SQLite check: true only when this operation is confirmed under the
     * named storage generation. Makes no network call. */
    async isConfirmedAt(operationId: Hex, generation: number): Promise<boolean> {
      await input.lease.assertHeld();
      assert(!closed, "web2_configuration_pin_closed");
      const row = await load(bytes32(operationId));
      return Boolean(row && row.state === "confirmed" && row.result_json && row.generation === generation);
    },
    async journal(operationId: Hex) {
      await input.lease.assertHeld();
      const row = await load(bytes32(operationId));
      if (!row) return null;
      return {
        operationId,
        state: row.state,
        generation: row.generation,
        uri: row.uri,
        sha256: row.sha256,
        byteLength: row.byte_length,
        providerReceipt: row.provider_receipt_json ? JSON.parse(row.provider_receipt_json) : null,
        result: row.result_json ? JSON.parse(row.result_json) : null,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return api;
}
export type Web2ConfigurationPins = Awaited<ReturnType<typeof openWeb2ConfigurationPins>>;
