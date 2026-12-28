import type { OwnerProviders, Provider, ProviderAction, ProviderPort, ProviderResult, ProviderView } from "./provider-access.ts";

/** Reads without a body, acts with one. Rejects with the server's `code`. */
export type ProviderSend = (kind: Provider, body?: Record<string, unknown>) => Promise<unknown>;

const refused = () => Error("Invalid connection answer");

function port(kind: Provider, send: ProviderSend): ProviderPort {
  async function read() {
    const view = await send(kind) as ProviderView | null;
    if (!view || !Number.isSafeInteger(view.generation) || view.generation < 0 ||
        !(view.saved === null || (kind === "genius" ? view.saved === true : typeof view.saved === "object"))) throw refused();
    return view;
  }
  return {
    read,
    async open() {
      // The server keeps an unsaved check for this page alone.
      const page = crypto.randomUUID().replaceAll("-", "");
      let used = false;
      return {
        read,
        async act(action: ProviderAction) {
          used = true;
          const result = await send(kind, { ...action, page }) as ProviderResult | null;
          if (typeof result?.state !== "string") throw refused();
          return result;
        },
        async dispose() {
          if (used) await send(kind, { op: "close", page });
        },
      };
    },
  };
}

export function httpProviders(send: ProviderSend) {
  return { genius: port("genius", send), openrouter: port("openrouter", send) } as Required<OwnerProviders>;
}
