// The real adapters against stand-ins for both services. No request leaves the test.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { checkGenius } from "../deploy/linux/trivia-genius.ts";
import { triviaProviders } from "../deploy/linux/trivia-providers.ts";
import { link, passage, radio, song } from "./fixtures/trivia-manual.ts";
import { privateFixture } from "./fixtures/trivia-private-host.ts";

const model = "openai/gpt-6.3-astra", id = () => randomBytes(16).toString("hex");
const path = "/api/trivia/songs/" + hashJson("post");

async function stand(t: TestContext) {
  const x = await privateFixture(t, false);
  const service = { paid: [] as any[], paths: [] as string[], lose: false, usage: 1.25, remaining: 5, full: false, price: "0.000008" };
  const data = (value: unknown) => Response.json({ data: value });
  const genius = (response: object) => Response.json({ meta: { status: 200 }, response });
  // As Genius answers: no hidden, deleted or next_page, and much that is not needed.
  const real = ({ type: _, hidden: _h, deleted: _d, annotations, ...ref }: any) => ({ ...ref, _type: "referent", is_description: false,
    annotations: annotations.map(({ hidden: _h, deleted: _d, ...note }: any) => note) });
  async function send(request: Request) {
    const url = new URL(request.url);
    service.paths.push(url.host + url.pathname);
    assert.equal(request.redirect, "error");
    const token = request.headers.get("authorization");
    if (url.host === "api.genius.com") {
      assert.equal(token, "Bearer genius-token");
      assert.equal(request.method, "GET");
      if (url.pathname === "/search") return genius({ hits: [{ result: { id: 40, url: link.replace("Harbor", "Other") } }, { result: { id: 41, url: link } }] });
      if (url.pathname === "/songs/41") return genius({ song });
      const page = Number(url.searchParams.get("page"));
      const notes = [passage(1), passage(2, radio)];
      const filler = Array.from({ length: 48 }, (_, i) => passage(i + 3, "Short."));
      return genius({ referents: (service.full ? page === 1 ? [...notes, ...filler] : [] : notes).map(real) });
    }
    assert.equal(url.host, "openrouter.ai");
    assert.equal(token, "Bearer router-token");
    switch (url.pathname.slice("/api/v1/".length)) {
      case "key": return data({ is_management_key: false, is_provisioning_key: false, limit: 5, limit_remaining: service.remaining, usage: service.usage });
      case "credits": return Response.json({}, { status: 403 });
      case "models/user": return data([{ id: model, created: x.state.now / 1000 - 86_400 }]);
      case "endpoints/zdr": return data([{ model_id: model, tag: "openai", status: 0, pricing: { prompt: service.price, completion: "0.00004" },
        supported_parameters: ["structured_outputs", "max_tokens", "reasoning", "response_format"] }]);
      case "chat/completions": {
        const body = await request.json() as any;
        service.paid.push(body);
        service.usage += 0.004;
        if (service.lose) throw Error("connection lost");
        const content = await x.f.host.complete({ ...body, stage: body.response_format.json_schema.name === "write_quiz" ? "write" : "verify" });
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }], usage: { cost: 0.004 } });
      }
    }
    throw Error("unexpected request");
  }
  const { verifyToken, verifyKey, ...ports } = triviaProviders(send, () => x.state.now);
  Object.assign(x.installation, ports);
  Object.assign(x.installation.connections, { verifyToken, verifyKey });
  await x.reopen();
  for (const kind of ["genius", "openrouter"] as const) {
    const page = id(), { generation } = await x.connect(kind);
    const { state, checkId, check } = await x.connect(kind, { op: "check", page, generation, secret: kind === "genius" ? "genius-token" : "router-token" });
    assert.equal(state, "ok");
    assert.doesNotMatch(JSON.stringify(check ?? {}), /rates/);
    assert.equal((await x.connect(kind, { op: "save", page, generation, checkId, requestId: id(),
      ...(kind === "genius" ? {} : { model, dailyCents: 100, maxCents: 72 }) })).state, "connection-saved");
  }
  async function call(body?: object, query = "") {
    const { origin } = x.installation;
    const response = await x.host().handle(new Request(origin + path + query, { method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { origin, "content-type": "application/json", "x-fixture-action": "yes", "x-fixture-principal": "operator" } }));
    return { status: response.status, ...await response.json() as any };
  }
  const press = async () => {
    const { revision } = await call(), request = id();
    return { request, answer: await call({ op: "generate", revision, request, url: link }) };
  };
  return { ...x, service, send, call, press };
}

test("a link becomes questions through the search, the annotations and one fixed, capped model", async t => {
  const x = await stand(t);
  const { request, answer } = await x.press();
  assert.equal(answer.state, "running");
  await x.host().wake();
  const done = await x.call(undefined, "?request=" + request);
  assert.deepEqual([done.state, done.added], ["done", 2]);
  assert.equal(x.service.paid.length, 3);
  for (const body of x.service.paid) {
    assert.deepEqual(body.provider, { only: ["openai"], allow_fallbacks: false, require_parameters: true, data_collection: "deny", zdr: true,
      max_price: { prompt: 8, completion: 40, request: 0 } });
    assert.equal(body.model, model);
    assert.ok(body.max_tokens > 0 && !("stage" in body));
  }
  assert.ok(x.service.paths.every(item => item.startsWith("api.genius.com/") || item.startsWith("openrouter.ai/api/v1/")));
});

test("a full page of annotations is followed by a look at the next one", async t => {
  const x = await stand(t);
  x.service.full = true;
  const { request } = await x.press();
  await x.host().wake();
  assert.equal((await x.call(undefined, "?request=" + request)).state, "done");
});

test("a lost answer is sent once and settled from the key's own total", async t => {
  const x = await stand(t);
  x.service.lose = true;
  const { request } = await x.press();
  await x.host().wake();
  assert.equal((await x.call()).state, "uncertain");
  x.state.now += 11 * 60_000;
  await x.reopen();
  await x.host().wake();
  assert.equal((await x.call(undefined, "?request=" + request)).state, "lost");
  assert.equal(x.service.paid.length, 1);
});

test("too little credit, a higher price or a refused key costs nothing", async t => {
  const x = await stand(t);
  x.service.remaining = 0.05;
  const first = await x.press();
  await x.host().wake();
  assert.equal((await x.call(undefined, "?request=" + first.request)).state, "failed");
  x.state.now += 6 * 60_000;
  x.service.remaining = 5;
  x.service.price = "0.5";
  assert.equal((await x.press()).answer.error, "trivia_not_ready");
  assert.equal(x.service.paid.length, 0);
  assert.equal(await checkGenius("genius-token", async () => Response.json({}, { status: 401 })), "rejected");
});
