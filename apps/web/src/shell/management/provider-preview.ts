import type { OwnerProviders, Provider, ProviderAction, ProviderPort, ProviderResult, ProviderView } from "./provider-access.ts";

// Display-only metadata for one simulated provider. The Linux service and
// its stored records never receive this field. An unknown receipt is masked.
export function simulatedEnding() {
  let confirmed: { generation: number; requestId: string; ending?: string } | undefined;
  function project(row: ProviderView): ProviderView {
    return row.saved && confirmed && row.generation === confirmed.generation && row.requestId === confirmed.requestId
      && confirmed.ending ? { ...row, ending: confirmed.ending } : row;
  }
  function session() {
    let pending: { id: string; ending?: string } | undefined;
    function observe(action: ProviderAction, result: ProviderResult) {
      if ((action.op === "check" || action.op === "refresh") && result.state === "ok" && result.checkId) {
        const ending = action.op === "check"
          ? action.secret.length >= 10 ? action.secret.slice(-4) : undefined
          : confirmed?.generation === action.generation ? confirmed.ending : undefined;
        pending = { id: result.checkId, ending: ending && /^[A-Za-z0-9._~+\/=-]{4}$/.test(ending) ? ending : undefined };
      } else if (action.op === "save" && result.state === "review" && result.checkId) {
        if (pending?.id === action.checkId) pending.id = result.checkId;
      } else if ((action.op === "save" || action.op === "disconnect") && result.state === "connection-saved") {
        if (!confirmed || confirmed.generation <= action.generation) {
          confirmed = { generation: action.generation + 1, requestId: action.requestId,
            ending: action.op === "save" && pending?.id === action.checkId ? pending.ending : undefined };
        }
        pending = undefined;
      } else if (!(action.op === "save" && result.state === "offline")) pending = undefined;
    }
    return { observe, clear() { pending = undefined; } };
  }
  return { project, session };
}

// Browser-only catalog responses. No provider or storage access.
export function previewProviders(failure?: () => "offline" | "rejected" | undefined): OwnerProviders {
  const check = {
    balanceCents: 1840, allowanceCents: 620,
    models: [{ id: "studio-low", name: "Studio low", maxCents: 72, questionCents: 1, recommended: true }],
  };
  function port(name: "genius"): ProviderPort<"genius">;
  function port(name: "openrouter"): ProviderPort<"openrouter">;
  function port(name: Provider): ProviderPort {
    const hint = simulatedEnding();
    let view: ProviderView = { generation: 0, requestId: null, saved: null };
    const read = async () => hint.project(view);
    return { read, async open() {
      const draft = hint.session();
      let active = true, checkId = "";
      return {
        read,
        async dispose() { active = false; draft.clear(); },
        async act(body) {
          if (!active || body.generation !== view.generation) {
            draft.clear();
            throw Object.assign(Error(), { code: "trivia_generation_changed" });
          }
          let result: ProviderResult;
          if (body.op === "check" || body.op === "refresh") {
            const refused = body.op === "check" && failure?.();
            if (refused) {
              checkId = "";
              draft.clear();
              return { state: refused };
            }
            checkId = crypto.randomUUID();
            result = { state: "ok", checkId, ...(name === "openrouter" ? { check: structuredClone(check) } : {}) };
          } else if (body.op === "skip") {
            checkId = "";
            result = { state: "ok" };
          } else {
            if (!("requestId" in body)) throw Error("Missing receipt");
            if (body.op === "save" && (!checkId || checkId !== body.checkId)) {
              draft.clear();
              throw Object.assign(Error(), { code: "trivia_check_expired" });
            }
            view = { generation: view.generation + 1, requestId: body.requestId,
              saved: body.op === "disconnect" ? null : body.model === undefined ? true :
                { check, model: body.model, dailyCents: body.dailyCents! } };
            checkId = "";
            result = { state: "connection-saved" };
          }
          draft.observe(body, result);
          return result;
        },
      };
    } };
  }
  return { genius: port("genius"), openrouter: port("openrouter") };
}
