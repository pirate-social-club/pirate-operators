// Ephemeral loopback UDP + TCP wire-DNS responder for Handshake public-zone tests.
// Speaks RFC 1035 wire packets so queryDnsUdp and queryDnsTcp exercise their real
// packet encoding, parsing and truncation fallback without any external network.
import dgram from "node:dgram";
import net, { type AddressInfo } from "node:net";
import { DNS_TYPE_CODES } from "../../../packages/community-names/hns-regtest-dns.ts";
import { encodeA, encodeAAAA, encodeName } from "../../../packages/community-names/v4-codec.ts";

export interface TestDnsAnswer {
  name: string;
  type: "A" | "AAAA" | "CNAME" | "TLSA";
  value: string;
  ttl?: number;
}

export interface TestDnsReply {
  rcode?: number;
  qr?: boolean;
  ra?: boolean;
  ad?: boolean;
  tc?: boolean;
  answers?: readonly TestDnsAnswer[];
}

export type TestDnsHandler = (query: {
  name: string;
  type: number;
  transport: "udp" | "tcp";
}) => TestDnsReply | null;

function readQuestion(packet: Uint8Array): { name: string; type: number; end: number } {
  const labels: string[] = [];
  let offset = 12;
  while (offset < packet.length) {
    const len = packet[offset]!;
    offset++;
    if (len === 0) break;
    labels.push(Buffer.from(packet.subarray(offset, offset + len)).toString("utf8"));
    offset += len;
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const type = view.getUint16(offset);
  return {
    name: labels.length ? `${labels.join(".").toLowerCase()}.` : ".",
    type,
    end: offset + 4,
  };
}

function encodeTlsaRdata(value: string): Uint8Array {
  const parts = value.trim().split(/\s+/);
  if (parts.length !== 4) throw new Error(`Invalid test TLSA value: ${value}`);
  const usage = Number(parts[0]);
  const selector = Number(parts[1]);
  const matchingType = Number(parts[2]);
  const digest = Buffer.from(parts[3]!, "hex");
  const out = new Uint8Array(3 + digest.length);
  out[0] = usage;
  out[1] = selector;
  out[2] = matchingType;
  out.set(digest, 3);
  return out;
}

function encodeAnswer(answer: TestDnsAnswer): Uint8Array {
  const owner = encodeName(answer.name.toLowerCase());
  const rdata =
    answer.type === "A"
      ? encodeA(answer.value)
      : answer.type === "AAAA"
        ? encodeAAAA(answer.value)
        : answer.type === "CNAME"
          ? encodeName(answer.value.toLowerCase())
          : encodeTlsaRdata(answer.value);
  const out = new Uint8Array(owner.length + 10 + rdata.length);
  out.set(owner, 0);
  const view = new DataView(out.buffer);
  const off = owner.length;
  view.setUint16(off, DNS_TYPE_CODES[answer.type]);
  view.setUint16(off + 2, 1);
  view.setUint32(off + 4, answer.ttl ?? 60);
  view.setUint16(off + 8, rdata.length);
  out.set(rdata, off + 10);
  return out;
}

function buildReply(query: Uint8Array, qEnd: number, reply: TestDnsReply): Uint8Array {
  const answers = (reply.answers ?? []).map(encodeAnswer);
  const question = query.subarray(12, qEnd);
  const total = 12 + question.length + answers.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  const reqView = new DataView(query.buffer, query.byteOffset, query.byteLength);
  view.setUint16(0, reqView.getUint16(0));
  const qr = reply.qr === false ? 0 : 0x8000;
  const rd = reqView.getUint16(2) & 0x0100;
  const ra = reply.ra === false ? 0 : 0x0080;
  const ad = reply.ad ? 0x0020 : 0;
  const tc = reply.tc ? 0x0200 : 0;
  const rcode = (reply.rcode ?? 0) & 0x0f;
  view.setUint16(2, qr | rd | ra | ad | tc | rcode);
  view.setUint16(4, 1);
  view.setUint16(6, answers.length);
  out.set(question, 12);
  let at = 12 + question.length;
  for (const part of answers) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export async function startWireDnsFixture(
  initial: TestDnsHandler,
  options?: { bindHost?: "127.0.0.1" | "::1" },
) {
  const bindHost = options?.bindHost ?? "127.0.0.1";
  let handler = initial;
  const calls: Array<{ name: string; type: number; transport: "udp" | "tcp" }> = [];

  for (let attempt = 0; attempt < 10; attempt++) {
    const sockets = new Set<net.Socket>();
    const tcp = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const len = buf.readUInt16BE(0);
          if (buf.length < 2 + len) break;
          const payload = new Uint8Array(buf.subarray(2, 2 + len));
          buf = buf.subarray(2 + len);
          const q = readQuestion(payload);
          calls.push({ name: q.name, type: q.type, transport: "tcp" });
          const reply = handler({ name: q.name, type: q.type, transport: "tcp" });
          if (!reply) continue;
          const wire = buildReply(payload, q.end, reply);
          const framed = Buffer.alloc(2 + wire.length);
          framed.writeUInt16BE(wire.length, 0);
          framed.set(wire, 2);
          socket.write(framed);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      tcp.once("error", reject);
      tcp.listen(0, bindHost, resolve);
    });
    const port = (tcp.address() as AddressInfo).port;
    const udp = dgram.createSocket(bindHost === "::1" ? "udp6" : "udp4");
    try {
      await new Promise<void>((resolve, reject) => {
        udp.once("error", reject);
        udp.bind(port, bindHost, () => {
          udp.removeListener("error", reject);
          resolve();
        });
      });
    } catch {
      udp.close();
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
      continue;
    }
    udp.on("message", (msg, rinfo) => {
      const payload = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
      const q = readQuestion(payload);
      calls.push({ name: q.name, type: q.type, transport: "udp" });
      const reply = handler({ name: q.name, type: q.type, transport: "udp" });
      if (!reply) return;
      const wire = buildReply(payload, q.end, reply);
      udp.send(wire, rinfo.port, rinfo.address);
    });
    return {
      host: bindHost,
      port,
      calls,
      setHandler(next: TestDnsHandler) {
        handler = next;
      },
      async close() {
        await new Promise<void>((resolve) => udp.close(() => resolve()));
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => tcp.close(() => resolve()));
      },
    };
  }
  throw new Error("Could not bind matching loopback UDP and TCP DNS ports.");
}
