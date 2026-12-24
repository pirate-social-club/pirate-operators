// A local stand-in for Infisical behind the real client library. It keeps
// values and refuses a login that was withdrawn, although its end is far away.
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { InfisicalSDK } from "@infisical/sdk";

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function infisicalLab(t: TestContext, projectId: string, values = new Map<string, string>()) {
  const withdrawn = new Set<string>(), requests: string[] = [];
  let logins = 0, latest = "", refusal: { status: number; body: string } = { status: 401, body: '{"message":"Your token has expired"}' };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const piece of request) body += piece;
    const url = new URL(request.url!, "http://lab"), name = decodeURIComponent(url.pathname.split("/").at(-1)!);
    requests.push(request.method + " " + name);
    if (withdrawn.has(request.headers.authorization!)) return void response.writeHead(refusal.status).end(refusal.body);
    if (request.method === "PATCH") values.set(name, JSON.parse(body).secretValue);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ secret: { secretKey: name, secretValue: values.get(name), type: "shared", version: 1, workspace: projectId,
      environment: url.searchParams.get("environment"), secretPath: url.searchParams.get("secretPath") } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return {
    requests, logins: () => logins,
    async login() {
      latest = part({}) + "." + part({ exp: 4_000_000_000, n: ++logins }) + ".x";
      return new InfisicalSDK({ siteUrl: "http://127.0.0.1:" + (server.address() as { port: number }).port }).auth().accessToken(latest);
    },
    withdraw(answer = refusal) { refusal = answer; withdrawn.add("Bearer " + latest); },
  };
}
