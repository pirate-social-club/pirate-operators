import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { canonical } from "../packages/community/common.ts";
import { inspectInstalledWeb2RenewalHost } from "../deploy/linux/web2-renewal-host.ts";
import {
  activatedHost,
  activatedPractice,
} from "./fixtures/web2-renewal-observation.ts";
import { h } from "./fixtures/web2-directory.ts";

test("renewal distinguishes untouched templates from partial activation", async (t) => {
  const host = await activatedHost(t, { practice: true });
  const { inputs, draft, controller, activation, dir, put } = host;
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(inputs, draft, controller);
  const first = await inspect();
  assert(!Object.hasOwn(first, "privatePracticeActivationDigest"));
  for (const f of [
    join(dirname(activation), "web2-private-practice-activation.json"),
    join(dir, "web2-private-practice-activation-applied.json"),
    join(inputs.wizardDirectory, "web2-activation-sidecar.json"),
    join(dir, "web2-private-practice-activation-restart.json"),
    join(inputs.wizardDirectory, ".web2-activation-interrupted.tmp"),
  ]) {
    await put(f, null);
    await assert.rejects(inspect);
    await rm(f);
  }
  assert.deepEqual(await inspect(), first);
});

test("only an unchanged signed practice and publishing pair can attest live instances", async (t) => {
  const host = await activatedHost(t, { practice: true });
  const { inputs, draft, controller, put, f, activationDigest, applied, file } =
    host;
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(inputs, draft, controller);
  const {
    ppFile,
    receipt,
    approval,
    signed,
    pp,
    ppDigest,
    practice,
    confirmed,
    roll,
  } = await activatedPractice(host);
  await put(ppFile, signed);
  await put(receipt, practice);
  await assert.rejects(inspect);
  await put(approval, confirmed);
  const active = await inspect();
  assert.equal(active.privatePracticeActivationDigest, ppDigest);
  assert.equal(active.activationDigest, activationDigest);
  for (const [path, correct, failures] of [
    [
      ppFile,
      signed,
      [f.service.sign(pp), f.host.sign({ ...pp, configurationSha256: h("e") })],
    ],
    [
      approval,
      confirmed,
      [
        { ...confirmed, confirmedOnChain: false },
        { ...confirmed, live: false },
        { ...confirmed, commandId: h("a") },
        { ...confirmed, validFromSeconds: confirmed.validFromSeconds - 1 },
        { ...confirmed, transactionHash: h("c") },
        { ...confirmed, activationPending: true },
      ],
    ],
    [
      receipt,
      practice,
      [
        { ...practice, publishingActivationDigest: "a".repeat(64) },
        { ...practice, containers: applied.containers },
        { ...practice, restartElapsedMs: -1 },
      ],
    ],
    [
      file,
      applied,
      [
        { ...applied, containers: practice.containers },
        { ...applied, activationDigest: "0".repeat(64) },
      ],
    ],
  ] as const) {
    for (const invalid of failures) {
      await put(path, invalid);
      await assert.rejects(inspect);
    }
    await put(path, correct);
  }
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(inputs, draft, {
      async inspect(signal) {
        await put(approval, { ...confirmed, activationPending: true });
        return controller.inspect(signal);
      },
    }),
  );
  await put(approval, confirmed);
  const latest = { ...applied, containers: roll() };
  assert.deepEqual(await inspect(), active);
  await put(receipt, { ...practice, publishingActivationDigest: "a".repeat(64) });
  await assert.rejects(inspect);
  await put(receipt, practice);
  // Both receipts predate the observation, but neither covers the other.
  await put(file, {
    ...applied,
    privatePracticeActivationDigest: ppDigest,
    containers: [applied.containers[0], latest.containers[1]],
  });
  await assert.rejects(inspect);
  const tied = { ...applied, containers: practice.containers };
  await put(file, tied);
  await assert.rejects(inspect);
  await put(file, { ...tied, privatePracticeActivationDigest: ppDigest });
  assert.deepEqual(await inspect(), active);
  await put(file, latest);
  await assert.rejects(inspect);
  await put(file, { ...latest, privatePracticeActivationDigest: ppDigest });
  assert.deepEqual(await inspect(), active);
  await rm(ppFile);
  await assert.rejects(inspect);
  await writeFile(ppFile, canonical(signed), { mode: 0o600 });
  await assert.rejects(inspect);
  await put(ppFile, signed);
  assert.deepEqual(await inspect(), active);
});
