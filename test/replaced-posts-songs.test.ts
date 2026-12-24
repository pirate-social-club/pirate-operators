// Replaced posts: songs and Dance commands.
// What can fail, and what the cases share, is in fixtures/replaced-posts.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { keccak256 } from "viem";
import { back, CARRIES_OUT, ended, refuse, REFUSES, site, songStates, verifier } from "./fixtures/replaced-posts.ts";

test("a song that the network left out or moved comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const state of songStates) {
    const { id, hash, raw, ...first } = await s.song(state), open = state === "sent and not confirmed";
    let { snapshot } = first;
    const again = async () => {
      await s.undo(snapshot);
      assert.equal(await s.receipt(hash), null);
      if (!open) assert.equal((await s.view(id)).phase, "publication", `${state}: its author does not read that it is posted`);
      snapshot = await s.mark();
    };
    if (!open) {
      await again();
      await s.settle(`${state}, lost`, () => back(s, hash), true);
      await again();
      s.restart();
      await s.settle(`${state}, lost before a restart`, () => back(s, hash), true);
      await again();
    }
    // At last the network itself puts it into another block.
    if (state !== "sent and not confirmed") await s.include(raw);
    await s.mine();
    if (state === "published") await s.settle(`${state}, moved`, async () =>
      JSON.parse((await s.operation(id)).result_json).blockHash === (await s.receipt(hash))!.blockHash);
    await s.settle(state, async () => await s.phase(id) === "published");
    await s.settle(`${state}, its receipt`, async () =>
      (await s.operation(id)).actual === String((await s.receipt(hash))!.gasUsed * (await s.receipt(hash))!.effectiveGasPrice), true);
    await s.published(id);
  }
  await ended(s);
});

test("a Dance command that the network left out comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const confirmed of [false, true]) {
    let snapshot = await s.mark();
    const { id, hash } = await s.dance(confirmed);
    for (const restarted of [false, true]) {
      await s.undo(snapshot);
      snapshot = await s.mark();
      if (restarted) s.restart();
      await s.settleDance("a Dance command", async () => await back(s, hash) && await s.danceState(id) === "latest");
    }
  }
  await ended(s);
});

test("a song that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const [index, state] of songStates.entries()) {
    const { id, raw, snapshot } = await s.song(state);
    await refuse(s, snapshot, [raw]);
    if (state !== "sent and not confirmed") assert.equal((await s.view(id)).phase, "publication", state);
    if (index % 2) s.restart();
    await s.settle(`${state}, refused`, async () => await s.phase(id) === "failed");
    const { phase, errorCode } = await s.view(id);
    assert.deepEqual([phase, errorCode], ["failed", "publication_configuration_outdated"], state);
    const { status, fee, actual } = await s.operation(id), { gasUsed, effectiveGasPrice } = (await s.receipt(keccak256(raw)))!;
    assert.deepEqual([status, fee, actual], ["failed", "settled", (gasUsed * effectiveGasPrice).toString()], state);
  }
  await ended(s);
});

test("a Dance command that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const confirmed of [false, true]) {
    const snapshot = await s.mark(), { id, raw } = await s.dance(confirmed);
    await s.undo(snapshot);
    await chain.rpc("anvil_setCode", [verifier, REFUSES]);
    assert.equal((await s.include(raw)).status, "reverted");
    await chain.rpc("anvil_setCode", [verifier, CARRIES_OUT]);
    await s.mine();
    chain.releaseSafe();
    await s.settleDance("a refused Dance command", async () => await s.danceState(id) === "canceled");
  }
  await ended(s);
});

test("a song that was lost when the owner renewed the permission comes to its end", { timeout: 600_000 }, async (t) => {
  // The fixture's installed original names the first permission, and only an
  // upgrade of the host replaces it. Without it, a renewal is enough.
  const s = await site(t, { nativeOriginal: false, ownerWindowSeconds: 120 }), { expiresAt } = s.f.application.grant,
    { id, hash } = await s.song("sent and not confirmed"), left = expiresAt * 1000 - Date.now();
  assert.ok(left > 0, "SETUP TOO SLOW: the song was lost only after the end. Nothing was tested.");
  // The next permission starts where this one ends.
  await new Promise((resolve) => setTimeout(resolve, left + 1000));
  await s.f.installOwnerWindow({ validFrom: expiresAt, expiresAt: expiresAt + 3600 });
  s.restart();
  await s.settle("the song of the earlier permission", () => back(s, hash));
  // Its own run refuses the new permission, so its catalogue entry stays open.
  await s.settle("its record", async () => (await s.operation(id)).status === "confirmed");
  assert.equal((await s.view(id)).errorCode, "publication_outdated_posted");
  const { status, fee } = await s.operation(id);
  assert.deepEqual([status, fee], ["confirmed", "settled"]);
  await ended(s);
});
