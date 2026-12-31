// The collector asks the backend which configuration files the active storage
// holds. Only a confirmed row of this very file under this very token counts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openWeb2ConfigurationPins } from "../deploy/linux/web2-configuration-pins.ts";
import { readCollectorPins } from "../deploy/linux/web2-production-bootstrap.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { filebaseBuckets } from "./fixtures/filebase-buckets.ts";

test("only files that the active storage has confirmed count for the collector", async t => {
  const installationId = "collector-ports", host = await communityStorageHost(installationId), storage = filebaseBuckets();
  const { lease, channel } = host, stateRoot = host.root;
  const token = (bucket: string) => Buffer.from(crypto.randomUUID() + ":secret:" + bucket).toString("base64");
  const vault = await openCommunityMediaVault({ stateRoot, lease, channel, keyRef: "community-media", keyGeneration: 1,
    installationId, send: storage.send });
  const pins = await openWeb2ConfigurationPins({ stateRoot, vault, lease, installationId, send: storage.send });
  t.after(async () => { await pins.close(); vault.dispose(); await host.close(); });
  const file = async (name: string) => {
    const bytes = new TextEncoder().encode(canonical({ name })), { uri, sha256 } = await preparePin(bytes, "application/json");
    return { operationId: hashJson(name), uri, bytes, sha256 };
  };
  const first = await file("first"), second = await file("second"), expected = [first, second];
  const confirmed = (files = expected) => readCollectorPins(pins, vault, files.map(({ operationId, sha256 }) => ({ operationId, sha256 })));
  assert.deepEqual(confirmed(), [], "no storage was saved");

  const save = async (key: string, baseGeneration: number | null) => {
    const saved = await vault.checkAndSave({ requestId: crypto.randomUUID().replaceAll("-", ""), token: key, baseGeneration });
    assert(saved.state === "saved");
    return saved.generation;
  };
  const original = token("community");
  storage.key(original);
  const generation = await save(original, null);
  await pins.pin(first);
  assert.deepEqual(confirmed(), [first.sha256], "a missing row");
  storage.failNextAdd("lost");
  await assert.rejects(pins.pin(second));
  assert.deepEqual(confirmed(), [first.sha256], "an add without an answer");
  await pins.pin(second);
  assert.deepEqual(confirmed(), [first.sha256, second.sha256]);
  assert.deepEqual(confirmed([second, first]), [second.sha256, first.sha256], "in the order asked for");
  assert.deepEqual(confirmed([{ ...first, sha256: second.sha256 }]), [], "another file under this operation");

  // Each call asks the journal again, also for a row that another one changed.
  const journal = new DatabaseSync(join(stateRoot, "web2-configuration-pins", "configuration-pins.sqlite"));
  const set = (state: string) => journal.prepare("UPDATE setup_pins SET state=? WHERE operation_id=?").run(state, first.operationId);
  set("uncertain");
  assert.deepEqual(confirmed(), [second.sha256], "a changed row");
  set("confirmed");
  assert.deepEqual(confirmed(), [first.sha256, second.sha256]);
  journal.close();

  // A new token has confirmed nothing until its files are checked under it.
  const next = token("community");
  storage.key(next, original);
  await save(next, generation);
  assert.deepEqual(confirmed(), []);
  await pins.pin(first);
  assert.deepEqual(confirmed(), [first.sha256]);
});
