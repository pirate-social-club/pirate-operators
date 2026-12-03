import { bytes32, exact, object } from "../packages/community/common.ts";
import { recognitionFailureEvent, reportRecognitionFailure } from "../packages/recognition/failure-diagnostics.ts";
import { configuredRecognitionRuntime, type SharedRecognitionEnv } from "./shared-recognition-configuration.ts";
import { reservationActions } from "./shared-recognition-reservations.ts";
import type { RecognitionWake } from "./shared-recognition-runtime.ts";

const unavailable = () => Response.json({ error: "recognition_configuration_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });

export default {
  async fetch(request, env) {
    const started = Date.now();
    let path = "", runtime: ReturnType<typeof configuredRecognitionRuntime>;
    try {
      path = new URL(request.url).pathname;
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
      for (const message of batch.messages) {
        const body = object(message.body);
        if (body.kind === "reservation") { exact(body, ["kind", "reservationId"]); if (typeof body.reservationId !== "string" || body.reservationId.length !== 66) throw new Error("invalid_recognition_wake"); bytes32(body.reservationId); }
        else { exact(body, ["kind", "recordingId"]); if (body.kind !== "recording") throw new Error("invalid_recognition_wake"); if (typeof body.recordingId !== "string" || body.recordingId.length !== 66) throw new Error("invalid_recognition_wake"); bytes32(body.recordingId); }
      }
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
