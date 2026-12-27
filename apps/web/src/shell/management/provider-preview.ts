import type { OwnerProviders, ProviderPort, ProviderView, SavedRouter } from "./provider-access.ts";

// Browser-only catalog responses. The component tests use the real temporary
// service. No credential, checked or otherwise, is held in these snapshots.
export function previewProviders(): OwnerProviders {
  let token: ProviderView<true> = { generation: 0, requestId: null, saved: null };
  let router: ProviderView<SavedRouter> = { generation: 0, requestId: null, saved: null };
  const check = {
    balanceCents: 1840, allowanceCents: 620,
    models: [{ id: "studio-low", name: "Studio low", maxCents: 72, questionCents: 22, recommended: true }],
  };
  const genius: ProviderPort<"genius"> = {
    read: async () => token,
    open: async () => ({
      read: async () => token, dispose: async () => {},
      async act(body) {
        if (body.op === "check" || body.op === "refresh") return { state: "ok", checkId: "token-check" };
        if (body.op === "skip") return { state: "ok" };
        if (!("requestId" in body)) throw Error("Missing receipt");
        token = { generation: token.generation + 1, requestId: body.requestId, saved: body.op === "save" ? true : null };
        return { state: "connection-saved" };
      },
    }),
  };
  const openrouter: ProviderPort<"openrouter"> = {
    read: async () => router,
    open: async () => ({
      read: async () => router, dispose: async () => {},
      async act(body) {
        if (body.op === "check" || body.op === "refresh") return { state: "ok", checkId: "model-check", check };
        if (body.op === "skip") return { state: "ok" };
        if (!("requestId" in body)) throw Error("Missing receipt");
        router = { generation: router.generation + 1, requestId: body.requestId,
          saved: body.op === "save" ? { check, model: body.model, dailyCents: body.dailyCents } : null };
        return { state: "connection-saved" };
      },
    }),
  };
  return { genius, openrouter };
}
