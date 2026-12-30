import assert from "node:assert/strict";
import test from "node:test";
import { preparedDeliveryModule } from "../harness/managed-configuration-delivery.ts";
import { buildManagedWeb2WorkerBundle, reviewedWorkerKind } from "../harness/managed-package.ts";
import { collectorEntry } from "../harness/managed-worker-prebundle.ts";
import { compareWorker } from "./managed-worker-comparison.ts";

// Run independently of ordinary delivery and the fixtures that require it.
test("selected recognition requires its own reviewed Worker bytes", async (t) => {
  assert(collectorEntry === "services/managed-recognition-entry.ts");
  const built = await buildManagedWeb2WorkerBundle(collectorEntry);
  assert.equal(built.outputFiles.length, 1);
  const { contents, text } = built.outputFiles[0];
  const [output] = Object.values(built.metafile.outputs);
  assert(output.entryPoint === collectorEntry && contents.length > 0);

  // The comparison records the entry hash. Recognition still has one role.
  t.diagnostic("selected managed recognition");
  compareWorker(t, "recognition", collectorEntry, contents, text, built.metafile);
  assert.deepEqual([...output.exports].sort(), ["Mailbox", "default"]);
  assert(output.imports.some(i => i.external && i.path === "cloudflare:workers"));

  const publishing = { schema: "pirate.managed-publishing-service/1", fixture: true };
  const recognition = { schema: "pirate.shared-recognition-service/1", fixture: true };
  assert.throws(
    () => preparedDeliveryModule(text, "recognition", publishing, recognition),
    /reviewed_application_bundle_changed/,
  );

  // Leave this case red until the selected identity has been independently reviewed.
  const kind = reviewedWorkerKind(collectorEntry);
  const deliver = (raw: string) => preparedDeliveryModule(raw, kind, publishing, recognition);
  assert(deliver(text).text.startsWith(text));
  assert.throws(() => deliver(text + "\n"), /reviewed_application_bundle_changed/);
});
