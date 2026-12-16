// Lab only. Sends the command's real HTTPS request to a server on 127.0.0.1.
// The token, value and certificate are synthetic. No provider is contacted.
//
// Ways the request could fail, written before the test:
// 1. It follows a redirect and sends the key to another address.
// 2. It sends the key again after a refusal, a limit or a lost connection.
// 3. It takes a cut off or oversized reply as a created secret.
// 4. It sends something other than the one reviewed create body.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const name = "FIXTURE_KEY", token = "fixture-login-token", value = "fixture-value";
const projectId = "11111111-2222-3333-4444-555555555555", secretPath = "/services/pirate-roles-test/bootstrap";
const path = "/api/v4/secrets/" + name;

// A child can trust the test certificate from its start. Its exit also ends any
// late retry, so the request count read afterwards is final. The fixed site is
// always swapped for the loopback server, and any other address is refused.
const child = `
const { infisicalRoleStore, postOnce } = await import(process.env.SOURCE);
const site = "https://app.infisical.com/";
let status = null;
const store = infisicalRoleStore({ auth: () => ({ getAccessToken: () => ${JSON.stringify(token)} }) },
  ${JSON.stringify(projectId)}, async (url, headers, body) => {
    if (!url.startsWith(site) || !/^https:\\/\\/127\\.0\\.0\\.1:[0-9]+\\/$/.test(process.env.LOOPBACK)) process.exit(2);
    const reply = await postOnce(process.env.LOOPBACK + url.slice(site.length), headers, body);
    status = reply.status;
    return reply;
  });
const created = await store.create(${JSON.stringify({ secretPath, secretName: name })}, ${JSON.stringify(value)})
  .then(() => true, () => false);
console.log(JSON.stringify({ created, status }));
`;

test("the real create request is sent once and never redirected", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "install-roles-tls-")));
  t.after(() => rm(directory, { recursive: true }));
  // The same local certificate command as harness/live-demo.ts.
  await run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", "key.pem", "-out", "cert.pem"], { cwd: directory });
  const cert = join(directory, "cert.pem");

  let connections = 0, seen: { line: string; authorization?: string; body: string }[] = [];
  let answer: (request: IncomingMessage, response: ServerResponse) => void;
  const server = createServer({ cert: await readFile(cert), key: await readFile(join(directory, "key.pem")) }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ line: request.method + " " + request.url, authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8") });
      // A followed redirect would succeed here, so it could not go unnoticed.
      if (request.url === path) answer(request, response);
      else success(response);
    });
  });
  server.on("secureConnection", () => { connections++; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); server.closeAllConnections(); await once(server, "close"); });
  const origin = "https://127.0.0.1:" + (server.address() as AddressInfo).port + "/";

  const json = JSON.stringify({ secret: { secretKey: name, version: 1 } });
  const success = (response: ServerResponse) => response.writeHead(200, { "content-type": "application/json" }).end(json);
  const status = (code: number, headers: Record<string, string> = {}) =>
    (_request: IncomingMessage, response: ServerResponse) => { response.writeHead(code, headers).end(json); };

  // Every refusal carries a valid success body, so only its status can refuse it.
  const cases: [string, typeof answer, { created: boolean; status: number | null }][] = [
    ["created", (_request, response) => { success(response); }, { created: true, status: 200 }],
    ...[301, 302, 307, 308].map((code): [string, typeof answer, { created: boolean; status: number }] =>
      ["redirect " + code, status(code, { location: origin + "redirect-target" }), { created: false, status: code }]),
    ...[400, 401, 408, 421, 429, 500, 503].map((code): [string, typeof answer, { created: boolean; status: number }] =>
      ["status " + code, status(code, { "retry-after": "0" }), { created: false, status: code }]),
    ["disconnect after the body arrived", (request) => { request.socket.destroy(); }, { created: false, status: null }],
    ["disconnect during the reply", (request, response) => {
      response.writeHead(200, { "content-length": String(json.length + 100) });
      response.write(json, () => request.socket.destroy());
    }, { created: false, status: null }],
    ["oversized reply", (_request, response) => { response.writeHead(200).end(json + " ".repeat(70_000)); }, { created: false, status: null }],
  ];
  for (const [title, reply, expected] of cases) await t.test(title, async () => {
    connections = 0;
    seen = [];
    answer = reply;
    const { stdout, stderr } = await run(process.execPath, ["--input-type=module", "-e", child], {
      timeout: 60_000, env: { NODE_EXTRA_CA_CERTS: cert, LOOPBACK: origin,
        SOURCE: pathToFileURL(join(process.cwd(), "harness/create-install-roles.ts")).href },
    });
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), expected);
    assert.equal(connections, 1);
    assert.deepEqual(seen.map(({ line, authorization }) => [line, authorization]), [["POST " + path, "Bearer " + token]]);
    assert.deepEqual(JSON.parse(seen[0]!.body), { projectId, environment: "staging", secretPath, type: "shared", secretValue: value });
  });
});
