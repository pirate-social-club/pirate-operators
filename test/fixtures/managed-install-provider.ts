// Preloaded into the real install command. Answers only the provider reads
// made before dispatch. Any other request outside loopback ends the process,
// because the stack tool would otherwise keep retrying it.
import { appendFileSync } from "node:fs";
import net from "node:net";

const file = process.env.INSTALL_PROVIDER_LOG!, token = process.env.INSTALL_PROVIDER_TOKEN!;
const loopback = (host: unknown) => ["127.0.0.1", "localhost", "::1"].includes(String(host));
const log = (kind: string, target: string) => appendFileSync(file, JSON.stringify([kind, target]) + "\n");
function refuse(target: string): never {
  log("refused", target);
  process.exit(70);
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  if (!options?.path && !loopback(options?.host ?? "localhost")) {
    refuse(String(options.host));
  }
  return connect.apply(this, args as never);
} as typeof connect;

const project = { id: 456, uid: 7, state: 1, region: "eu-west-1", buckets: [{ id: 123 }] };
const bucket = { id: 123, uid: 7, state: 1, region: "eu-west-1", type: "File", access_permission: "private", num: 0, size: 0 };
const replies: [RegExp, unknown][] = [
  [/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/a{32}\/tokens\/verify$/, { success: true, errors: [],
    result: { id: token, status: "active", expires_on: new Date(Date.now() + 3600_000).toISOString() } }],
  [/^https:\/\/api-v2\.acrcloud\.com\/api\/base-projects\/456$/, { data: project }],
  [/^https:\/\/api-v2\.acrcloud\.com\/api\/buckets\/123$/, { data: bucket }],
  [/^https:\/\/api-v2\.acrcloud\.com\/api\/base-projects\/456\/buckets-status$/,
    { data: { File: [{ nodes: { status: 1 }, buckets: [{ id: 123 }] }] } }],
];
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init), url = new URL(request.url);
  if (loopback(url.hostname)) return original(request);
  const reply = request.method === "GET" ? replies.find(([path]) => path.test(request.url)) : undefined;
  if (!reply) refuse(request.method + " " + request.url);
  log("provider", request.url);
  return Response.json(reply[1]);
};
