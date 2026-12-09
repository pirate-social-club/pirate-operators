import assert from "node:assert/strict";
import test from "node:test";
import { preparedDeliveryModule } from "../harness/managed-configuration-delivery.ts";
import {
  buildManagedWeb2DeliveryModules,
  buildManagedWeb2WorkerBundle,
  MANAGED_WEB2_WORKER_ENTRIES,
} from "../harness/managed-package.ts";

test("managed Web2 Worker bundles match reviewed delivery digest pins using identical package build options", async () => {
  const publishingFixture = { schema: "pirate.managed-publishing-service/1", fixture: true };
  const recognitionFixture = { schema: "pirate.shared-recognition-service/1", fixture: true };

  // Build each entry via the exact exported bundle step used by managedWeb2ServicesPackage
  // and pass its output through preparedDeliveryModule.
  for (const { kind, entry } of MANAGED_WEB2_WORKER_ENTRIES) {
    const built = await buildManagedWeb2WorkerBundle(entry);
    assert.equal(built.outputFiles?.length, 1);
    const original = built.outputFiles![0]!.text;
    assert(original.length > 0, `${entry} bundle must be non-empty`);

    const delivered = preparedDeliveryModule(
      original,
      kind,
      publishingFixture,
      recognitionFixture,
    );
    assert(delivered.text.startsWith(original));
    assert.match(delivered.digest, /^0x[0-9a-f]{64}$/);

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
