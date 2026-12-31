import { insist } from "../packages/community/common.ts";
import { configuredRecognitionRuntime } from "./shared-recognition-configuration.ts";
import { recognitionWorker } from "./shared-recognition-worker.ts";

export { Mailbox } from "./recognition-mailbox.ts";

// Only a package selected by the verified installation policy uses this entry.
// Missing bindings or records must never enable direct delivery.
export default recognitionWorker([], (env, purpose) => {
  const mailbox = env.RECOGNITION_MAILBOX;
  insist(mailbox, "collector_mailbox_required", 503);
  return configuredRecognitionRuntime(env, purpose, { mailbox });
});
