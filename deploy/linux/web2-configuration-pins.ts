import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Hex } from "viem";
import { canonical, bytes32, hashText, insist } from "../../packages/community/common.ts";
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
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import { waitForKeyService } from "./managed-key-channel.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";

const SCHEMA = `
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
  } catch (error) {
    db.close();
    throw error;
  }
  const send = input.send ?? ((request: Request) => fetch(request));
  const inFlight = new Set<Hex>();
  let closed = false;
  const load = async (operationId: Hex) =>
    db.prepare("SELECT * FROM setup_pins WHERE operation_id=?").bind(operationId).first<SetupPinRow>();
  const api = {
    async pin(value: { operationId: Hex; uri: string; bytes: Uint8Array; sha256: Hex }) {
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
      const gone = await input.vault.goneThrough();
      if (gone && row.generation !== null) {
        // The community lives, and cannot come back without this file. It was seen in the
        // new bucket, and the key of that time may be revoked by now.
        if (row.generation > gone && row.state === "confirmed" && row.result_json) return;
        const active = await input.vault.activeGeneration();
        insist(active !== null, "community_storage_access_unconfirmed", 503);
        const found = row.generation <= gone ? "missing"
          : await input.vault.useToken((token) => holdsPin(intent.uri.slice(7), token, send), active);
        insist(found !== "unavailable", "community_storage_access_unconfirmed", 503);
        if (found === "held") await db.prepare("UPDATE setup_pins SET generation=? WHERE operation_id=? AND generation=?")
          .bind(active, value.operationId, row.generation).run();
        // The bytes are here, so it is sent again. A second copy under the same address does no harm.
        else await db.prepare(
          "UPDATE setup_pins SET state='prepared',generation=NULL,provider_receipt_json=NULL,result_json=NULL WHERE operation_id=? AND generation=?",
        ).bind(value.operationId, row.generation).run();
        row = (await load(value.operationId))!;
      } else if (
        row.generation !== null &&
        !row.result_json &&
        (row.state === "uncertain" || (row.state === "running" && !inFlight.has(value.operationId)))
      ) {
        const reset = async () => {
          await db.prepare(
            "UPDATE setup_pins SET state='prepared',generation=NULL,provider_receipt_json=NULL,result_json=NULL WHERE operation_id=? AND state=? AND generation=? AND result_json IS NULL",
          ).bind(value.operationId, row!.state, row!.generation).run();
          row = (await load(value.operationId))!;
        };
        if (pinRefusalStatus(row.provider_receipt_json) !== null) {
          await reset();
        } else {
          const probe = (gen: number) => waitForKeyService(
            () => input.vault.useToken((token) => holdsPin(intent.uri.slice(7), token, send), gen),
            () => false,
          );
          const found = await probe(row.generation);
          if (found !== "held") {
            const active = await input.vault.activeGeneration();
            insist(active !== null, "community_storage_access_unconfirmed", 503);
            const current = active === row.generation ? found : await probe(active);
            insist(current !== "unavailable", "community_storage_access_unconfirmed", 503);
            if (current === "held") {
              await db.prepare(
                "UPDATE setup_pins SET generation=? WHERE operation_id=? AND state=? AND generation=? AND result_json IS NULL",
              ).bind(active, value.operationId, row.state, row.generation).run();
              row = (await load(value.operationId))!;
            } else {
              await reset();
            }
          }
        }
      }
      if (row.state === "confirmed" && row.result_json) {
        try {
          const generation = row.generation;
          insist(generation !== null, "web2_configuration_pin_generation_missing", 503);
          await input.vault.useToken((token) => reconcilePin(intent, token, send), generation);
        } catch {
          throw Object.assign(new Error("web2_configuration_pin_uncertain"), { code: "web2_configuration_pin_uncertain" });
        }
        return;
      }
      let generation = row.generation, claimed = false;
      const firstDispatch = row.state === "prepared";
      if (firstDispatch) {
        const active = await input.vault.status();
        insist(active?.observation.outcome === "ok", "community_storage_access_unconfirmed", 503);
        generation = active.generation;
      }
      const claim = async () => {
        const rows = await db.batch([
          db.prepare(
            "UPDATE setup_pins SET state='running',generation=?,provider_receipt_json=NULL WHERE operation_id=? AND state='prepared' RETURNING operation_id",
          ).bind(generation, value.operationId),
        ]);
        insist(rows[0]!.results.length === 1, "web2_configuration_pin_dispatch_changed", 409);
        claimed = true;
        inFlight.add(value.operationId);
      };
      insist(generation !== null, "web2_configuration_pin_generation_missing", 503);
      const used = generation;
      try {
        const pin = await waitForKeyService(() => input.vault.useToken(async (token) => {
          if (firstDispatch) {
            await claim();
            return await addPin(intent, value.bytes, token, async (receipt) => {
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
        throw error;
      } finally {
        if (claimed) inFlight.delete(value.operationId);
      }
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
