/** One community copy as a stream: a header line, encrypted frames and a digest.
 *
 * It is not cohort-archive.ts. That format records a receipt that every writer
 * has stopped, needs all bytes twice on the server's disk and ends at 32 GiB.
 *
 * Each copy has a new AES-256-GCM key, wrapped to the owner's RSA public key. The
 * frame's counter and a last-frame mark are its nonce, so a frame cannot move, be
 * missing or be cut off. The digest at the end needs no key: it lets the machine
 * that pulls a copy see that all of it arrived. */
import assert from "node:assert/strict";
import {
  constants, createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  privateDecrypt, publicEncrypt, randomBytes, type KeyObject,
} from "node:crypto";
import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";

export const COPY_SCHEMA = "pirate.community-copy/1";
const FRAME = 1024 ** 2, TAG = 16, DIGEST = 32, MAX_LINE = 16 * 1024;
/** The last file of a copy: what is missing from it and what was left out. */
export const REPORT = "copy-result.json";
export const SITE = /^[a-z0-9][a-z0-9-]{0,99}$/;

export interface CopyHeader { schema: typeof COPY_SCHEMA; site: string; createdAt: string; recipient: string; wrappedKey: string }

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
const der = (key: KeyObject) => key.export({ format: "der", type: "spki" });
export const recipientOf = (key: KeyObject) => sha256(der(key)).toString("hex");

function rsa(key: KeyObject) {
  assert(key.asymmetricKeyType === "rsa" && key.asymmetricKeyDetails!.modulusLength! >= 3072, "copy_key_invalid");
  return key;
}
export const readPublicKey = (value: string | Buffer) => rsa(typeof value === "string"
  ? createPublicKey({ key: Buffer.from(value, "base64url"), format: "der", type: "spki" }) : createPublicKey(value));
export const publicKeyArgument = (key: KeyObject) => der(key).toString("base64url");

function nonce(index: number, last: boolean) {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(index, 4);
  bytes[11] = last ? 1 : 0;
  return bytes;
}
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

/** The full check, which also compares each index with its table. The server and
 * `open` both use this one. */
export function databaseWhole(file: string) {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return (db.prepare("PRAGMA integrity_check(1)").get() as { integrity_check?: string }).integrity_check === "ok"; }
    finally { db.close(); }
  } catch (error) {
    // SQLITE_CORRUPT and SQLITE_NOTADB: too damaged to be read. A full disk is not damage.
    if ([11, 26].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff)) return false;
    throw error;
  }
}

/** Writes files into `out`. Only `finish` makes the stream complete. */
export function copyWriter(out: Writable, site: string, publicKey: KeyObject, now = new Date()) {
  assert(SITE.test(site), "copy_site_invalid");
  const key = randomBytes(32), hash = createHash("sha256");
  const header: CopyHeader = {
    schema: COPY_SCHEMA, site, createdAt: now.toISOString(), recipient: recipientOf(rsa(publicKey)),
    wrappedKey: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key).toString("base64"),
  };
  const line = Buffer.from(JSON.stringify(header) + "\n"), aad = sha256(line);
  let index = 0, bytes = 0, begun = false, pending: Buffer[] = [], held = 0;
  let failure: Error | undefined;
  out.on("error", error => { failure = error; });

  async function send(part: Buffer) {
    if (failure) throw failure;
    bytes += part.length;
    // The callback comes when the reader took the bytes, or with its failure.
    await new Promise<void>((resolve, reject) => out.write(part, error => error ? reject(error) : resolve()));
  }
  const hashed = (part: Buffer) => { hash.update(part); return send(part); };
  async function frame(plain: Buffer, last: boolean) {
    if (!begun) { begun = true; await hashed(line); }
    const cipher = createCipheriv("aes-256-gcm", key, nonce(index++, last), { authTagLength: TAG });
    cipher.setAAD(aad);
    await hashed(Buffer.concat([Buffer.of(last ? 1 : 0), u32(plain.length), cipher.update(plain), cipher.final(), cipher.getAuthTag()]));
  }
  async function put(part: Buffer) {
    // A copy, because the caller may use its buffer again.
    pending.push(Buffer.from(part)); held += part.length;
    // A full frame waits, because it can be the last one, which has its own mark.
    if (held <= FRAME) return;
    const all = Buffer.concat(pending);
    let at = 0;
    for (; all.length - at > FRAME; at += FRAME) await frame(all.subarray(at, at + FRAME), false);
    pending = [Buffer.from(all.subarray(at))]; held = all.length - at;
  }
  const record = (value: unknown) => {
    const text = Buffer.from(JSON.stringify(value));
    assert(text.length <= MAX_LINE, "copy_record_too_long");
    return Buffer.concat([u32(text.length), text]);
  };
  return {
    header,
    /** Exactly `size` bytes must follow, or the copy never becomes complete. */
    async file(path: string, size: number, content: AsyncIterable<Buffer> | Iterable<Buffer>) {
      await put(record({ path, size }));
      let seen = 0;
      for await (const part of content) {
        seen += part.length;
        assert(seen <= size, "copy_source_changed");
        await put(part);
      }
      assert(seen === size, "copy_source_changed");
    },
    async finish<T extends object>(summary: T) {
      await put(record({ end: true }));
      await frame(Buffer.concat(pending), true);
      key.fill(0);
      const digest = hash.digest();
      await send(digest);
      return { ...summary, createdAt: header.createdAt, bytes, sha256: digest.toString("hex") };
    },
  };
}

/** Reads the header line that starts a copy, or undefined while it is not all there. */
export function copyHeader(start: Buffer): { header: CopyHeader; length: number } | undefined {
  const end = start.subarray(0, MAX_LINE).indexOf(10);
  if (end < 0) { assert(start.length < MAX_LINE, "copy_format_invalid"); return; }
  let header: CopyHeader;
  try { header = JSON.parse(start.toString("utf8", 0, end)) as CopyHeader; } catch { throw new Error("copy_format_invalid"); }
  assert(header?.schema === COPY_SCHEMA && SITE.test(header.site) && /^[0-9a-f]{64}$/.test(header.recipient) &&
    typeof header.wrappedKey === "string" && new Date(header.createdAt).toISOString() === header.createdAt, "copy_format_invalid");
  return { header, length: end + 1 };
}

/** Passes the bytes of a copy on. It ends without an error only if the digest at
 * the end belongs to everything before it. `header` runs before the first byte. */
export async function* wholeCopy(source: AsyncIterable<Buffer>, header: (value: CopyHeader) => void) {
  const hash = createHash("sha256");
  let tail: Buffer = Buffer.alloc(0), known = false;
  for await (const part of source) {
    tail = Buffer.concat([tail, part]);
    if (!known) {
      const found = copyHeader(tail);
      if (!found) continue;
      header(found.header); known = true;
    }
    if (tail.length <= DIGEST) continue;
    const ready = tail.subarray(0, tail.length - DIGEST);
    hash.update(ready);
    yield ready;
    tail = Buffer.from(tail.subarray(ready.length));
  }
  assert(known && tail.length === DIGEST && hash.digest().equals(tail), "copy_incomplete");
  yield tail;
}

export interface CopyReceipt { sha256: string; bytes: number }

/** Decrypts a copy and gives its files in order. Nothing is given that was not
 * authenticated, and it fails unless the last frame, the end mark and the digest
 * are there and nothing follows. `about` runs before the first file.
 * `verified` runs only after the trailer and EOF, counting the trailer too. */
export async function* copyFiles(
  file: string, privateKeyPem: Buffer, about: (header: CopyHeader) => void, verified?: (receipt: CopyReceipt) => void,
): AsyncGenerator<{ path: string; size: number; content: AsyncGenerator<Buffer> }> {
  const privateKey = rsa(createPrivateKey(privateKeyPem));
  const source = wholeCopy(createReadStream(file), about);
  let have: Buffer = Buffer.alloc(0), bytes = 0;
  async function need(size: number) {
    if (have.length < size) {
      const parts = [have];
      let length = have.length;
      while (length < size) {
        const { value, done } = await source.next();
        assert(!done, "copy_incomplete");
        parts.push(value as Buffer); length += (value as Buffer).length;
      }
      have = Buffer.concat(parts);
    }
    const part = have.subarray(0, size);
    have = have.subarray(size);
    bytes += part.length;
    return part;
  }
  let key: Buffer | undefined;
  try {
    let found = copyHeader(have);
    while (!found) {
      const { value, done } = await source.next();
      assert(!done, "copy_incomplete");
      have = Buffer.concat([have, value as Buffer]);
      found = copyHeader(have);
    }
    const { header, length } = found;
    assert(header.recipient === recipientOf(createPublicKey(privateKey)), "copy_made_for_another_key");
    const aad = sha256(await need(length));
    key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(header.wrappedKey, "base64"));
    assert(key.length === 32, "copy_format_invalid");

    let index = 0, ended = false, plain: Buffer = Buffer.alloc(0);
    async function frame() {
      assert(!ended, "copy_format_invalid");
      const mark = (await need(1))[0]!, size = (await need(4)).readUInt32BE();
      assert(mark <= 1 && size <= FRAME, "copy_format_invalid");
      const sealed = await need(size + TAG);
      ended = mark === 1;
      const cipher = createDecipheriv("aes-256-gcm", key!, nonce(index++, ended), { authTagLength: TAG });
      cipher.setAAD(aad); cipher.setAuthTag(sealed.subarray(size));
      let opened: Buffer;
      try { opened = Buffer.concat([cipher.update(sealed.subarray(0, size)), cipher.final()]); }
      catch { throw new Error("copy_changed"); }
      plain = Buffer.concat([plain, opened]);
    }
    async function take(size: number) {
      while (plain.length < size) await frame();
      const part = plain.subarray(0, size);
      plain = plain.subarray(size);
      return part;
    }
    async function* content(size: number) {
      for (let left = size; left > 0;) {
        if (!plain.length) await frame();
        const part = await take(Math.min(left, plain.length));
        left -= part.length;
        yield part;
      }
    }
    for (;;) {
      const size = (await take(4)).readUInt32BE();
      assert(size <= MAX_LINE, "copy_format_invalid");
      const row = JSON.parse((await take(size)).toString()) as { path?: string; size?: number; end?: true };
      if (row.end) break;
      assert(typeof row.path === "string" && Number.isSafeInteger(row.size) && row.size! >= 0, "copy_format_invalid");
      const body = content(row.size!);
      yield { path: row.path, size: row.size!, content: body };
      for await (const _ of body); // Whatever the caller did not read.
    }
    assert(ended && !plain.length, "copy_format_invalid");
    // `wholeCopy` compares the digest when the source ends.
    const trailer = await need(DIGEST);
    assert(!have.length && (await source.next()).done, "copy_incomplete");
    verified?.({ sha256: trailer.toString("hex"), bytes });
  } finally {
    key?.fill(0);
    await source.return(undefined);
  }
}
