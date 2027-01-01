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
export function changesNothing(report: unknown): boolean;
export function cleanReconciliation(report: unknown, classes: readonly string[]): boolean;
export type Role = "publish" | "recognition";
export interface Installation { publish: string; recognition: string; mailboxNamespaceId: string | null }
interface VersionView { sha256: string; bindings: Record<string, { sha256: string | null }> }
export function checkInstalledMailbox(view: VersionView, installation: Installation): void;
export interface Target { installation: Installation; accountId: string; tokenId: string; prefix: string; workerIds: Partial<Record<Role, string>>; zoneIds: string[] }
export type Api = (method: string, path: string, body?: unknown, armed?: boolean) => Promise<any>;
/** `message` is a fixed code. `more` holds names of fields, roles and an HTTP status, never provider text or a token. */
export class Stop extends Error { constructor(code: string, more?: Record<string, unknown>); more: Record<string, any> }
export function sha(bytes: string | Uint8Array): string;
export function everyPage(get: (path: string) => Promise<any>, path: string, key: string): Promise<any[]>;
export function rightsCheck(target: Pick<Target, "accountId" | "prefix">): { path: string; body: unknown };
export function readPackage(directory: string, prefix: string): { profileHash: string; roles: Record<Role, { sha256: string }> };
export function cloudflare(target: Target, token: string, fetcher?: typeof fetch): Api;
export function reader(target: Target, api: Api): {
  head(role: Role): Promise<{ version: string }>;
  version(role: Role, id: string): Promise<{ view: VersionView }>;
};
export function store(state: string): {
  plan(digest: string): any; attempts: number; has(name: string): boolean; load(name: string): any; bytes(name: string): Uint8Array;
  rolledBack(attempt: number): boolean; applied(attempt: number): boolean;
};
export function run(options: { mode: "plan" | "update" | "verify" | "rollback"; state: string; target?: string; approve?: string; tokenId?: string },
  connect: (target: Target) => Api, sleep?: (ms: number) => Promise<unknown>, seen?: (phase: string) => void): Promise<Record<string, any>>;
