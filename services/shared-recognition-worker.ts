import { recognitionFailureEvent, reportRecognitionFailure } from "../packages/recognition/failure-diagnostics.ts";
import { configuredRecognitionRuntime, type SharedRecognitionEnv } from "./shared-recognition-configuration.ts";
import { reservationActions } from "./shared-recognition-reservations.ts";
import { collectorCapability, collectorFetch, type CollectorCapability } from "./shared-recognition-collector.ts";
import { recognitionWake, type RecognitionWake } from "../packages/recognition/wake.ts";

const unavailable = () => Response.json({ error: "recognition_configuration_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });

export default {
  async fetch(request, env: SharedRecognitionEnv & { [collectorCapability]?: CollectorCapability }) {
    const started = Date.now();
    let path = "", runtime: ReturnType<typeof configuredRecognitionRuntime>;
    try {
      path = new URL(request.url).pathname;
      if (path.startsWith("/v1/collector/") && env[collectorCapability])
        return await collectorFetch(request, env[collectorCapability]);
      // The existing handler still authenticates the signed publisher request.
      runtime = configuredRecognitionRuntime(env, ["/v1/reservations/status", "/v1/catalog/publications/status"].includes(path) ? "read" : "effect");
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
    let runtime: ReturnType<typeof configuredRecognitionRuntime>;
    try { runtime = configuredRecognitionRuntime(env); }
    catch (error) {
      reportRecognitionFailure(undefined, () => recognitionFailureEvent({ event: "recognition_queue_failure", stage: "configuration" }, error, Date.now() - started));
      throw error;
    }
    await runtime.queue(batch);
  },
  async scheduled(_event, env) {
    // Recovery enqueues due persisted originals. It never supplies a result.
    await configuredRecognitionRuntime(env).scheduled();
  },
} satisfies ExportedHandler<SharedRecognitionEnv, RecognitionWake>;
