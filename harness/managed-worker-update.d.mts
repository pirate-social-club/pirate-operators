export interface InstalledWorker { workerId: string; version: string; sha256: string }
export interface ServedWorker { readonly version: string; readonly sha256: string }
/** Digests are without 0x. `installed` is the original deployment, `live` what the update serves. */
export interface UpdatedWorker { readonly installed: ServedWorker; readonly live: ServedWorker }
export interface VerifiedWorkerUpdate {
  readonly receipt: string;
  readonly zonesChecked: readonly string[] | "no zone checked";
  readonly workers: { readonly publish: UpdatedWorker; readonly recognition: UpdatedWorker };
}
export function acceptReceipt(input: {
  state: string; receipt: string; accountId: string; prefix: string; profileHash: string;
  workers: { publish: InstalledWorker; recognition: InstalledWorker };
}, send: (path: string, body?: unknown) => Promise<any>): Promise<VerifiedWorkerUpdate | null>;
export function isVerifiedUpdate(value: unknown): boolean;
