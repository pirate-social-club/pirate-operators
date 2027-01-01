// The stand-in is plain JavaScript. Its tests check values, not types.
export const A: string, TID: string, TOKEN: string, CANARY: string, NAMESPACE: string, P: string, R: string, ORIGIN: string, root: string;
export function uuid(n: number): string;
export function pack(label: string, change?: Record<string, unknown>): { dir: string; code(role: string): string; p: any; hash: string };
export function reply(status: number, body: unknown): Response;
export function world(options?: Record<string, unknown>): any;
