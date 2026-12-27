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
    question: number;
    loseReply: boolean;
    pause: boolean;
    unavailable: boolean;
  };
  read(): Promise<{ genius: ProviderView<true>; openrouter: ProviderView<SavedRouter> }>;
  reopen(): Promise<void>;
  saveElsewhere(): Promise<void>;
  resume(): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}
