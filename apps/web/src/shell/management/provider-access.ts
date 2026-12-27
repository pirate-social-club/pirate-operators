import type { RouterCheck, TriviaPreferences } from "../../../../../packages/community/trivia-settings.ts";

export type Provider = "genius" | "openrouter";
export type SavedRouter = TriviaPreferences & { check: RouterCheck };
export interface ProviderView<T extends true | SavedRouter = true | SavedRouter> {
  generation: number;
  requestId: string | null;
  saved: T | null;
  /** Optional display hint from a confirmed simulated save. */
  ending?: string;
}
export type Mutation<P extends Provider = Provider> = { generation: number; requestId: string } & (
  | { op: "disconnect" }
  | ({ op: "save"; checkId: string } & (P extends "openrouter" ? { maxCents: number } & TriviaPreferences : { model?: never; dailyCents?: never; maxCents?: never }))
);
export type ProviderAction<P extends Provider = Provider> = Mutation<P>
  | { op: "check"; generation: number; secret: string }
  | { op: "skip" | "refresh"; generation: number };
export interface ProviderResult {
  state: "ok" | "review" | "connection-saved" | "offline" | "rejected";
  checkId?: string;
  check?: RouterCheck;
}

// The host authorizes every action. Each open owns a distinct pending check,
// even when two tabs are looking at the same saved generation.
type Saved<P extends Provider> = P extends "genius" ? true : SavedRouter;
export interface ProviderSession<P extends Provider = Provider> {
  act(action: ProviderAction<P>): Promise<ProviderResult>;
  read(): Promise<ProviderView<Saved<P>>>;
  dispose(): Promise<void>;
}
// The host must serialize read/open behind disposal of a previous session.
// Disposal fences pending checks immediately and drains committed writes.
export interface ProviderPort<P extends Provider = Provider> {
  read(): Promise<ProviderView<Saved<P>>>;
  open(): Promise<ProviderSession<P>>;
}
export type OwnerProviders = { [P in Provider]?: ProviderPort<P> };
