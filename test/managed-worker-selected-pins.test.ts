import assert from "node:assert/strict";
import test from "node:test";
import { Miniflare } from "miniflare";
import { canonical, hashJson } from "../packages/community/common.ts";
import { preparedDeliveryModule } from "../harness/managed-configuration-delivery.ts";
import { buildManagedWeb2DeliveryModules, buildManagedWeb2WorkerBundle, reviewedWorkerKind } from "../harness/managed-package.ts";
import { collectorEntry } from "../harness/managed-worker-prebundle.ts";
import { compareWorker } from "./managed-worker-comparison.ts";

// Load the unmodified delivery as a second module so workerd resolves the
// Worker runtime import. Exercise the actual handlers without any credentials.
const probe = `
  import application, * as worker from "./delivery.mjs";
  export default {
    async fetch(request, env, ctx) {
      async function invoke(event, bindings) {
        try {
          if (event === "fetch") {
            const response = await application.fetch(request, bindings, ctx);
            return [response.status, (await response.json()).error];
          }
          if (event === "queue") {
            const messages = [{ body: { kind: "unknown", recordingId: "" } }];
            await application.queue({ messages }, bindings, ctx);
          } else {
            await application.scheduled({}, bindings, ctx);
          }
          return "unexpected success";
        } catch (error) {
          return error.message;
        }
      }
      const events = ["fetch", "queue", "scheduled"];
      const run = bindings => Promise.all(events.map(event => invoke(event, bindings)));
      return Response.json({
        mailbox: typeof worker.Mailbox === "function",
        actual: await run(env),
        mismatch: await run({ MANAGED_CONFIGURATION_DIGEST: "wrong" }),
        publishing: await run({ ...env, MANAGED_PUBLISHING_CONFIGURATION_JSON: "{}" }),
        recognition: await run({ ...env, RECOGNITION_CONFIGURATION_JSON: "{}" }),
      });
    },
  };
`;

// Record the selected graph before exercising either ordinary application.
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

  const kind = reviewedWorkerKind(collectorEntry);
  const deliver = (raw: string) => preparedDeliveryModule(raw, kind, publishing, recognition);
  assert(deliver(text).text.startsWith(text));
  assert.throws(() => deliver(text + "\n"), /reviewed_application_bundle_changed/);
  assert.equal(kind, "selected-recognition");
  assert.throws(() => reviewedWorkerKind(collectorEntry + ".other"), /collector_bundle_review_required/);

  const ordinary = await buildManagedWeb2DeliveryModules(publishing, recognition);
  const [publisher, recognizer] = ordinary.bundles.map(bundle => bundle.outputFiles[0].text);
  const applications = [
    ["publishing", publisher],
    ["recognition", recognizer],
    [kind, text],
  ] as const;
  for (const [identity, raw] of applications) {
    for (const [other] of applications) {
      if (other !== identity) assert.throws(
        () => preparedDeliveryModule(raw, other, publishing, recognition),
        /reviewed_application_bundle_changed/,
      );
    }
    assert.throws(() => preparedDeliveryModule(raw + "\n", identity, publishing, recognition),
      /reviewed_application_bundle_changed/);
    for (const unknown of ["unknown", "constructor", "__proto__", [identity]]) {
      assert.throws(() => Reflect.apply(preparedDeliveryModule, undefined, [raw, unknown, publishing, recognition]),
        /reviewed_application_bundle_changed/);
    }

    const delivered = preparedDeliveryModule(raw, identity, publishing, recognition);
    const isPublishing = identity === "publishing";
    const selected = identity === "selected-recognition";
    const digest = hashJson({
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing),
      ...(isPublishing ? {} : { RECOGNITION_CONFIGURATION_JSON: canonical(recognition) }),
    });
    assert.equal(delivered.digest, digest);
    assert(delivered.text.startsWith(raw));
    const runtime = new Miniflare({
      cf: false, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      bindings: { MANAGED_CONFIGURATION_DIGEST: digest },
      modules: [
        { type: "ESModule", path: "probe.mjs", contents: probe },
        { type: "ESModule", path: "delivery.mjs", contents: delivered.text },
      ],
      outboundService() { throw new Error("unexpected outbound request"); },
    });
    try {
      const response = await runtime.dispatchFetch("https://fixture.invalid/");
      assert.equal(response.status, 200);
      const unavailable = isPublishing ? "managed_profile_unavailable" : "recognition_configuration_unavailable";
      const actual = [
        [503, unavailable],
        isPublishing ? unavailable : "invalid_recognition_wake",
        selected ? "collector_mailbox_required" : unavailable,
      ];
      const ambiguous = Array(3).fill("ambiguous_managed_configuration_delivery");
      assert.deepEqual(await response.json(), {
        mailbox: selected, actual,
        mismatch: Array(3).fill("managed_configuration_delivery_mismatch"),
        publishing: ambiguous,
        recognition: isPublishing ? actual : ambiguous,
      }, identity);
    } finally {
      await runtime.dispose();
    }
  }
});
