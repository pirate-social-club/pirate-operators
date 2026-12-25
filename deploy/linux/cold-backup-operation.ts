import type { CohortIdentity } from "./cohort-manifest.ts";

export interface ColdBackupReceipt {
  archiveSha256: string; manifestSha256: string; encryptedBytes: number;
  output: string; sourceMachineIdSha256: string; identity: CohortIdentity;
  roles: string[]; writerFenceSha256: string;
}
