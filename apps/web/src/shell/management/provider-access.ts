import type { RouterCheck, TriviaPreferences } from "../../../../../packages/community/trivia-settings.ts";

export type Provider = "genius" | "openrouter";
export type SavedRouter = TriviaPreferences & { check: RouterCheck };
export interface ProviderView<T extends true | SavedRouter = true | SavedRouter> {
  generation: number;
  requestId: string | null;
  saved: T | null;
}
export type Mutation = { generation: number; requestId: string } & (
  | { op: "disconnect" }
  | { op: "save"; checkId: string }
  | ({ op: "save"; checkId: string; maxCents: number } & TriviaPreferences)
);
export type ProviderAction = Mutation
  | { op: "check"; generation: number; secret: string }
  | { op: "skip" | "refresh"; generation: number };
export interface ProviderResult {
  state: "ok" | "review" | "connection-saved" | "offline" | "rejected";
  checkId?: string;
  check?: RouterCheck;
}

// The host authorizes every action. Each open owns a distinct pending check,
// even when two tabs are looking at the same saved generation.
export interface ProviderSession {
  act(action: ProviderAction): Promise<ProviderResult>;
  read(): Promise<ProviderView>;
  dispose(): Promise<void>;
}
export interface ProviderPort {
  read(): Promise<ProviderView>;
  open(): Promise<ProviderSession>;
}
export type OwnerProviders = Partial<Record<Provider, ProviderPort>>;
