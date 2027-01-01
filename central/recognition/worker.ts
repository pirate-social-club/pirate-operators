/** Shared Recognition Cloudflare Worker entrypoint for a stage.
 * Keeps one signed service policy in RECOGNITION_SERVICE_POLICY_JSON and reads
 * verified community registrations from ADMISSION_DB on request, queue, and
 * scheduled paths. Exports Mailbox for Handshake communities while ordinary
 * HTTPS communities run direct HTTPS collectors. */
import type { RecognitionWake } from "../../packages/recognition/wake.ts";
import { Mailbox } from "../../services/recognition-mailbox.ts";
import {
  configuredDynamicRecognitionRuntime,
  type DynamicRecognitionOptions,
} from "../../services/shared-recognition-configuration.ts";
import { recognitionWorker, type WorkerEnv } from "../../services/shared-recognition-worker.ts";
import { selectedNetwork } from "../network.ts";
import { recognitionAvailabilityResponse } from "./availability.ts";

export { Mailbox };

export interface SharedRecognitionWorkerEnv extends WorkerEnv {
  NETWORK: string;
}

export function createSharedRecognitionWorker(options?: DynamicRecognitionOptions) {
  const inner = recognitionWorker([], (env, purpose) => {
    const stageEnv = env as SharedRecognitionWorkerEnv;
    selectedNetwork(stageEnv.NETWORK);
    return configuredDynamicRecognitionRuntime(stageEnv, purpose, {
      mailbox: stageEnv.RECOGNITION_MAILBOX,
      ...options,
    });
  });

  return {
    async fetch(request: Request, env: SharedRecognitionWorkerEnv) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/v1/internal/availability") {
        return recognitionAvailabilityResponse(env);
      }
      return inner.fetch(request as Parameters<typeof inner.fetch>[0], env);
    },
    queue(batch: MessageBatch<RecognitionWake>, env: SharedRecognitionWorkerEnv) {
      return inner.queue(batch, env);
    },
    scheduled(event: ScheduledController, env: SharedRecognitionWorkerEnv) {
      return inner.scheduled(event, env);
    },
  } satisfies ExportedHandler<SharedRecognitionWorkerEnv, RecognitionWake>;
}

export default createSharedRecognitionWorker();
