import assert from "node:assert/strict";

export const model = "openai/gpt-6.3-astra";
export const geniusToken = "fixture-genius-never-return";
export const routerToken = "fixture-router-never-return";

export function triviaProviders() {
  const paths: string[] = [];
  const state = {
    balance: 1, usage: 0, remaining: 2 as number | null, scope: true, management: false,
    custody: true, experimental: false, age: 4, structured: true, offline: false, redirect: false, oversized: false,
    rate: "0.00004", routes: true, now: Date.UTC(2026, 11, 27),
  };
  const send = async (request: Request) => {
    const url = new URL(request.url);
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error");
    assert.equal(request.body, null);
    paths.push(url.pathname);
    const token = request.headers.get("authorization");
    if (url.origin === "https://api.genius.com") {
      assert.equal(url.pathname, "/search");
      assert.equal(url.searchParams.get("q"), "music");
      return token === "Bearer " + geniusToken
        ? Response.json({ meta: { status: 200 }, response: { hits: [] } })
        : new Response(null, { status: 401 });
    }
    assert.equal(url.origin, "https://openrouter.ai");
    assert.equal(url.search, "");
    if (token !== "Bearer " + routerToken) return new Response(null, { status: 401 });
    if (state.offline) throw Error(routerToken);
    if (state.redirect) return Response.redirect("https://example.invalid/");
    if (state.oversized) return new Response(" ".repeat(5_000_000) + "{}");
    const routes = [
      [model, "openai"],
      ...(state.experimental ? [["deepseek/deepseek-v4.1-flash-1214", "deepinfra/fp8"], ["mistralai/mistral-5-flash", "mistral/zdr"]] : []),
    ];
    switch (url.pathname) {
      case "/api/v1/key":
        return Response.json({ data: {
          is_management_key: state.management, is_provisioning_key: false,
          limit: state.remaining === null ? null : 5, limit_remaining: state.remaining, label: routerToken,
        } });
      case "/api/v1/credits":
        return state.scope ? Response.json({ data: { total_credits: state.balance, total_usage: state.usage } })
          : new Response(null, { status: 403 });
      case "/api/v1/models/user":
        return Response.json({ data: routes.map(([id]) => ({ id, name: routerToken, created: state.now / 1000 - 86400 * state.age })) });
      case "/api/v1/endpoints/zdr":
        return Response.json({ data: routes.map(([model_id, route]) => ({
          model_id, tag: state.routes ? route : "unreviewed", status: 0,
          pricing: { prompt: "0.000008", completion: state.rate, request: 0, internal_reasoning: "0" },
          supported_parameters: ["reasoning", "max_tokens", "response_format", ...(state.structured ? ["structured_outputs"] : [])],
        })) });
      default: throw Error("Unexpected provider request");
    }
  };
  return { state, paths, trivia: { send, now: () => state.now, available: () => state.custody } };
}
