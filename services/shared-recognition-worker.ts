import { insist } from "../packages/community/common.ts";
import { recognitionMailboxTransport } from "../packages/recognition/collector-channel.ts";
import type { Mailbox } from "./recognition-mailbox.ts";
import { recognitionFailureEvent, reportRecognitionFailure } from "../packages/recognition/failure-diagnostics.ts";
import {
  configuredDynamicRecognitionRuntime,
  configuredRecognitionRuntime,
  type DynamicRecognitionOptions,
  type SharedRecognitionEnv,
} from "./shared-recognition-configuration.ts";
import { reservationActions } from "./shared-recognition-reservations.ts";
import { collectorFetch, collectorSelections, type CollectorRecords } from "./shared-recognition-collector.ts";
import { recognitionWake, type RecognitionWake } from "../packages/recognition/wake.ts";

const unavailable = () => Response.json({ error: "recognition_configuration_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });

export interface WorkerEnv extends SharedRecognitionEnv {
  RECOGNITION_MAILBOX?: DurableObjectNamespace<Mailbox>;
}

type RecognitionRuntime = ReturnType<typeof configuredRecognitionRuntime>;
type ConfigureRecognition = (
  env: WorkerEnv,
  purpose: "read" | "effect",
  records?: CollectorRecords,
) => RecognitionRuntime | Promise<RecognitionRuntime>;

// Only the recognition entry owns this transport. All events use the same
// installation checks and a selected site must never fall back to HTTPS.
function configureWorker(
  env: WorkerEnv,
  purpose: "read" | "effect",
  records: CollectorRecords = [],
  dynamicOptions?: DynamicRecognitionOptions,
): RecognitionRuntime | Promise<RecognitionRuntime> {
  if (env.RECOGNITION_SERVICE_POLICY_JSON && !env.RECOGNITION_CONFIGURATION_JSON) {
    return configuredDynamicRecognitionRuntime(env, purpose, {
      mailbox: env.RECOGNITION_MAILBOX,
      ...dynamicOptions,
    });
  }
  if (!records.length) return configuredRecognitionRuntime(env, purpose);
  const runtime: RecognitionRuntime = configuredRecognitionRuntime(env, purpose, trust => {
    const selections = collectorSelections(records, trust);
    return (scope, signer, profile) => {
      const selection = selections.get(scope.communityId);
      if (!selection) return;
      const mailbox = env.RECOGNITION_MAILBOX;
      insist(mailbox && selection.installationId === scope.installationId &&
        selection.publisher === scope.publisher && selection.siteOrigin === scope.origin &&
        selection.serviceOrigin === profile.origin && selection.signer === profile.signer,
        "collector_installation_changed", 503);
      return recognitionMailboxTransport(selection, signer, request =>
        collectorFetch(request, mailbox, selections, id => runtime.collectorConfiguration(id)));
    };
  });
  return runtime;
}

// Fixed records use the single-revision transport. The managed entry supplies
// its own configuration factory for all three events.
export function recognitionWorker(records: CollectorRecords, configure: ConfigureRecognition = configureWorker) {
  return {
    async fetch(request, env: WorkerEnv) {
      const started = Date.now();
      let path = "", runtime: RecognitionRuntime;
      try {
        path = new URL(request.url).pathname;
        if (path.startsWith("/v1/collector/") && records.length) {
          if (!env.RECOGNITION_MAILBOX) return unavailable();
          let selected;
          try { selected = collectorSelections(records, JSON.parse(env.SERVICE_CONFIGURATION_TRUST_JSON)); }
          catch { return new Response(null, { status: 403 }); }
          return await collectorFetch(request, env.RECOGNITION_MAILBOX, selected,
            async id => (await configure(env, "effect")).collectorConfiguration(id));
        }
        // The existing handler still authenticates the signed publisher request.
        runtime = await configure(env, ["/v1/reservations/status", "/v1/catalog/publications/status"].includes(path) ? "read" : "effect", records);
        if (runtime.collect && path.startsWith("/v1/collector/")) return await runtime.collect(request);
      } catch (error) {
        // Construction failed before any handler could log: report it once here.
        reportRecognitionFailure(undefined, () => recognitionFailureEvent({ event: "recognition_request_failure",
          action: reservationActions.get(path), stage: "configuration" }, error, Date.now() - started));
        return unavailable();
      }
      // Failures past construction are logged by the runtime and its handlers.
      try { return await runtime.fetch(request); }
      catch { return unavailable(); }
    },
    async queue(batch, env) {
      const started = Date.now();
      try {
        for (const message of batch.messages) recognitionWake(message.body);
      } catch (error) {
        // One line for the whole batch, with no kind, ID or other body data:
        // nothing in the batch is trusted yet. The batch is still rejected whole.
        reportRecognitionFailure(undefined, () => {
          const event = recognitionFailureEvent({ event: "recognition_queue_failure", stage: "wake_validation" }, error, Date.now() - started);
          return event.code === "unexpected" ? { ...event, code: "invalid_recognition_wake" } : event;
        });
        throw error;
      }
      let runtime: RecognitionRuntime;
      try { runtime = await configure(env, "effect", records); }
      catch (error) {
        reportRecognitionFailure(undefined, () => recognitionFailureEvent({ event: "recognition_queue_failure", stage: "configuration" }, error, Date.now() - started));
        throw error;
      }
      await runtime.queue(batch);
    },
    async scheduled(_event, env) {
      // Recovery enqueues due persisted originals. It never supplies a result.
      await (await configure(env, "effect", records)).scheduled();
    },
  } satisfies ExportedHandler<WorkerEnv, RecognitionWake>;
}

export default recognitionWorker([]);
