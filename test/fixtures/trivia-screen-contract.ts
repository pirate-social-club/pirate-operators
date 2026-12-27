import type { OwnerProviders, ProviderView, SavedRouter } from "../../apps/web/src/shell/management/provider-access.ts";

export interface ScreenHost {
  ports: OwnerProviders;
  calls: string[];
  state: {
    now: number;
    allowance: number | null;
    balance: number | null;
    models: boolean;
    price: number;
    question: number | undefined;
    loseReply: boolean;
    pause: boolean;
    unavailable: boolean;
    authorized: boolean;
    custody: boolean;
    offline: boolean;
    rejectKey?: boolean;
    drop: boolean;
    alternative: boolean;
    lastKey: "original" | "replacement" | undefined;
  };
  read(): Promise<{ genius: ProviderView<true>; openrouter: ProviderView<SavedRouter> }>;
  reopen(): Promise<void>;
  saveElsewhere(provider?: "genius" | "openrouter"): Promise<void>;
  resume(): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}
