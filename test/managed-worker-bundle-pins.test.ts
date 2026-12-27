import { hashText } from "../packages/community/common.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { hashText } from "../packages/community/common.ts";
import { preparedDeliveryModule } from "../harness/managed-configuration-delivery.ts";
import {
  buildManagedWeb2DeliveryModules,
  buildManagedWeb2WorkerBundle,
  MANAGED_WEB2_WORKER_ENTRIES,
} from "../harness/managed-package.ts";

test("managed Web2 Worker bundles match reviewed delivery digest pins using identical package build options", async (t) => {
  const publishingFixture = { schema: "pirate.managed-publishing-service/1", fixture: true };
  const recognitionFixture = { schema: "pirate.shared-recognition-service/1", fixture: true };

  // Build each entry via the exact exported bundle step used by managedWeb2ServicesPackage
  // and pass its output through preparedDeliveryModule.
  const work = await mkdtemp(join(tmpdir(), "pirate-worker-pins-"));
  try {
    const originals = new Map<string, string>();
    for (const { kind, entry } of MANAGED_WEB2_WORKER_ENTRIES) {
      const built = await buildManagedWeb2WorkerBundle(entry);
      assert.equal(built.outputFiles?.length, 1);
      const original = built.outputFiles![0]!.text;
      assert(original.length > 0, `${entry} bundle must be non-empty`);
      originals.set(kind, original);
      const symbol = /([a-zA-Z_$][\w$]*) as default\b/.exec(original.slice(original.lastIndexOf("export{")))?.[1];
      t.diagnostic(`${kind} bundle ${hashText(original)} default ${symbol}`);
      const meta = built.metafile!;
      const output = Object.values(meta.outputs)[0]!;
      for (const path of [
        "packages/recognition/canonical-protocol.ts",
        "packages/recognition/collector-channel.ts",
        "packages/recognition/collector-stream.ts",
        "services/shared-recognition-configuration.ts",
        "services/shared-recognition-runtime.ts",
        "services/shared-recognition-collector.ts",
        "services/shared-recognition-worker.ts",
        "services/recognition-mailbox.ts",
        "services/community-recognition-collector.ts",
      ]) {
        if (meta.inputs[path])
          t.diagnostic(`managed input ${kind} ${path} emitted ${output.inputs[path]?.bytesInOutput ?? 0} bytes`);
      }
    }
    for (const { kind } of MANAGED_WEB2_WORKER_ENTRIES) {
      const original = originals.get(kind)!;

      // Keep the measured identity visible even when the reviewed pin refuses delivery.
      console.log(kind, hashText(original), original.slice(-200).match(/\b(\w+) as default\b/)?.[1]);
      const delivered = preparedDeliveryModule(
        original,
        kind,
        publishingFixture,
        recognitionFixture,
      );
      assert(delivered.text.startsWith(original));
      assert.match(delivered.digest, /^0x[0-9a-f]{64}$/);

      // Import the wrapped delivery module to verify the pinned minified
      // default-export symbol wraps fetch, scheduled, and queue cleanly.
      const modulePath = join(work, `${kind}.mjs`);
      await writeFile(modulePath, delivered.text, { mode: 0o600 });
      const loaded = (await import(pathToFileURL(modulePath).href)) as {
        default?: { fetch?: unknown; scheduled?: unknown; queue?: unknown };
      };
      assert.equal(typeof loaded.default?.fetch, "function");
      assert.equal(typeof loaded.default?.scheduled, "function");
      assert.equal(typeof loaded.default?.queue, "function");

      // Any bundle change must be rejected with reviewed_application_bundle_changed.
      assert.throws(
        () =>
          preparedDeliveryModule(
            `${original}\n`,
            kind,
            publishingFixture,
            recognitionFixture,
          ),
        /reviewed_application_bundle_changed/,
      );
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  // Exercise the combined delivery builder called directly by managedWeb2ServicesPackage.
  const combined = await buildManagedWeb2DeliveryModules(
    publishingFixture,
    recognitionFixture,
  );
  assert.equal(combined.bundles.length, MANAGED_WEB2_WORKER_ENTRIES.length);
  assert.equal(
    combined.deliveryModules.length,
    MANAGED_WEB2_WORKER_ENTRIES.length,
  );
  for (const module of combined.deliveryModules) {
    assert.match(module.digest, /^0x[0-9a-f]{64}$/);
  }
});
