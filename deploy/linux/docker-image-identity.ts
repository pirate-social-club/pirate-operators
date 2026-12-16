import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { createJSON, hash, privateDirectory, privateFile, rawDigest } from "./backend-state.ts";
import { canonicalDigest, readPrivateText } from "./installed-records.ts";

export const DOCKER_STORE_CLASSIC = "classic" as const;
export const DOCKER_STORE_CONTAINERD = "containerd-snapshotter" as const;
export const CONTAINERD_SNAPSHOTTER_DRIVER_TYPE = "io.containerd.snapshotter.v1" as const;
export const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json" as const;
export const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json" as const;
export const OCI_CONFIG_MEDIA_TYPE = "application/vnd.oci.image.config.v1+json" as const;
export const OCI_LAYER_TAR_MEDIA_TYPE = "application/vnd.oci.image.layer.v1.tar" as const;
export const DOCKER_OCI_IMAGE_BINDING_SCHEMA = "pirate.docker-oci-image-binding/1" as const;
export type DockerStoreMode = typeof DOCKER_STORE_CLASSIC | typeof DOCKER_STORE_CONTAINERD;

export interface DockerOciImageBinding {
  schema: typeof DOCKER_OCI_IMAGE_BINDING_SCHEMA;
  configDigest: string; configSize: number; configJson: string;
  manifestDigest: string; manifestMediaType: typeof OCI_MANIFEST_MEDIA_TYPE; manifestSize: number; manifestJson: string;
  os: "linux"; architecture: "amd64"; user: string; entrypoint: string[]; cmd: string[]; rootFsLayers: string[];
}
export interface VerifiedDockerImageIdentity {
  storeMode: DockerStoreMode; canonicalImageId: string; daemonImageId: string; binding: DockerOciImageBinding | null;
}

const SHA256_RE = /^sha256:[a-f0-9]{64}$/, BLOB_PATH_RE = /^blobs\/sha256\/[a-f0-9]{64}$/;
const MAX_META = 16 * 1024 * 1024, MAX_BLOB_JSON = 1024 * 1024, CHUNK_BYTES = 1024 * 1024, MAX_TAR = 32 * 1024 ** 3;
const BINDING_KEYS = [
  "architecture", "cmd", "configDigest", "configJson", "configSize", "entrypoint",
  "manifestDigest", "manifestJson", "manifestMediaType", "manifestSize", "os", "rootFsLayers", "schema", "user",
] as const;

const asRecord = (v: unknown, c: string): Record<string, unknown> => { assert(v !== null && typeof v === "object" && !Array.isArray(v), c); return v as Record<string, unknown>; };
const asDigest = (v: unknown, c: string): string => { assert(typeof v === "string" && SHA256_RE.test(v), c); return v; };
const asPosInt = (v: unknown, c: string): number => { assert(typeof v === "number" && Number.isSafeInteger(v) && v > 0, c); return v; };
const asStrList = (v: unknown, c: string): string[] => { assert(Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"), c); return v as string[]; };
const exactKeys = (o: Record<string, unknown>, k: readonly string[], c: string): void => { const a = Object.keys(o).sort(); assert(a.length === k.length && a.every((x, i) => x === k[i]), c); };
const sameStrs = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export function parseStrictJson(raw: string, code = "docker_identity_json_invalid"): unknown {
  let i = 0;
  const ws = () => { while (i < raw.length && /[\t\n\r ]/.test(raw[i]!)) i++; };
  const str = (): string => {
    assert(raw[i] === '"', code);
    const start = i++;
    while (i < raw.length) { const ch = raw[i++]; if (ch === "\\") { assert(i < raw.length, code); i++; } else if (ch === '"') return JSON.parse(raw.slice(start, i)) as string; }
    assert.fail(code);
  };
  const scan = (depth: number): void => {
    assert(depth <= 32, code); ws(); assert(i < raw.length, code);
    const ch = raw[i];
    if (ch === "{" || ch === "[") {
      const close = ch === "{" ? "}" : "]"; i++; ws();
      if (raw[i] === close) { i++; return; }
      const seen = ch === "{" ? new Set<string>() : null;
      for (;;) {
        if (seen) { ws(); const k = str(); assert(!seen.has(k), code); seen.add(k); ws(); assert(raw[i] === ":", code); i++; }
        scan(depth + 1); ws();
        if (raw[i] === ",") { i++; continue; }
        assert(raw[i] === close, code); i++; return;
      }
    }
    if (ch === '"') { str(); return; }
    const start = i; while (i < raw.length && !/[\s,\]}]/.test(raw[i]!)) i++; assert(i > start, code);
  };
  scan(0); ws(); assert(i === raw.length, code);
  return JSON.parse(raw) as unknown;
}

export function classifyDockerStoreMode(info: unknown): DockerStoreMode {
  const row = asRecord(info, "docker_store_mode_ambiguous");
  assert(typeof row.Driver === "string" && row.Driver.length > 0, "docker_store_mode_ambiguous");
  const driverTypes: string[] = [];
  if (row.DriverStatus !== undefined && row.DriverStatus !== null) {
    assert(Array.isArray(row.DriverStatus), "docker_store_mode_ambiguous");
    for (const pair of row.DriverStatus) {
      assert(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string", "docker_store_mode_ambiguous");
      if (pair[0] === "driver-type") driverTypes.push(pair[1]);
    }
  }
  if (driverTypes.length > 0) { assert(row.Driver === "overlayfs" && driverTypes.every((t) => t === CONTAINERD_SNAPSHOTTER_DRIVER_TYPE), "docker_store_mode_ambiguous"); return DOCKER_STORE_CONTAINERD; }
  assert(row.Driver === "overlay2", "docker_store_mode_ambiguous");
  return DOCKER_STORE_CLASSIC;
}

/** Cryptographically verify an OCI manifest <-> canonical config identity binding. */
export function verifyDockerOciImageBinding(
  rawBinding: unknown,
  expected: { configDigest: string; user?: string; argv?: readonly string[]; os?: "linux"; architecture?: "amd64" },
): DockerOciImageBinding {
  const expectedConfig = asDigest(expected.configDigest, "oci_binding_config_digest_invalid");
  const row = asRecord(rawBinding, "oci_binding_invalid");
  exactKeys(row, BINDING_KEYS, "oci_binding_invalid");
  assert(row.schema === DOCKER_OCI_IMAGE_BINDING_SCHEMA, "oci_binding_schema_invalid");
  const configDigest = asDigest(row.configDigest, "oci_binding_config_digest_invalid");
  assert(configDigest === expectedConfig, "oci_binding_config_digest_mismatch");
  const manifestDigest = asDigest(row.manifestDigest, "oci_binding_manifest_digest_invalid");
  assert(manifestDigest !== configDigest, "oci_binding_manifest_digest_invalid");
  assert(row.manifestMediaType === OCI_MANIFEST_MEDIA_TYPE, "oci_binding_manifest_media_type_invalid");
  const configSize = asPosInt(row.configSize, "oci_binding_config_size_invalid"), manifestSize = asPosInt(row.manifestSize, "oci_binding_manifest_size_invalid");
  assert(configSize <= MAX_META && manifestSize <= MAX_META, "oci_binding_size_limit");
  assert(typeof row.configJson === "string" && typeof row.manifestJson === "string", "oci_binding_invalid");
  const configBytes = Buffer.from(row.configJson, "utf8"), manifestBytes = Buffer.from(row.manifestJson, "utf8");
  assert(configBytes.byteLength === configSize, "oci_binding_config_size_mismatch");
  assert("sha256:" + hash(configBytes) === configDigest, "oci_binding_config_digest_mismatch");
  assert(manifestBytes.byteLength === manifestSize, "oci_binding_manifest_size_mismatch");
  assert("sha256:" + hash(manifestBytes) === manifestDigest, "oci_binding_manifest_digest_mismatch");
  const cfg = asRecord(parseStrictJson(row.configJson, "oci_binding_config_json_invalid"), "oci_binding_config_json_invalid");
  const os = expected.os ?? "linux", architecture = expected.architecture ?? "amd64";
  assert(row.os === os && cfg.os === os && row.architecture === architecture && cfg.architecture === architecture, "oci_binding_launch_mismatch");
  const cfgLaunch = asRecord(cfg.config, "oci_binding_config_json_invalid"), user = row.user;
  assert(typeof user === "string" && user.length > 0 && cfgLaunch.User === user, "oci_binding_launch_mismatch");
  const entrypoint = asStrList(row.entrypoint, "oci_binding_launch_mismatch"), cmd = asStrList(row.cmd, "oci_binding_launch_mismatch");
  assert(sameStrs(asStrList(cfgLaunch.Entrypoint, "oci_binding_launch_mismatch"), entrypoint) && sameStrs(asStrList(cfgLaunch.Cmd, "oci_binding_launch_mismatch"), cmd), "oci_binding_launch_mismatch");
  if (expected.user !== undefined) assert(user === expected.user, "oci_binding_launch_mismatch");
  if (expected.argv !== undefined) assert(sameStrs([...entrypoint, ...cmd], expected.argv), "oci_binding_launch_mismatch");
  const rootfs = asRecord(cfg.rootfs, "oci_binding_layers_invalid");
  exactKeys(rootfs, ["diff_ids", "type"], "oci_binding_layers_invalid");
  assert(rootfs.type === "layers", "oci_binding_layers_invalid");
  const diffIds = asStrList(rootfs.diff_ids, "oci_binding_layers_invalid");
  for (const d of diffIds) asDigest(d, "oci_binding_layers_invalid");
  const rootFsLayers = asStrList(row.rootFsLayers, "oci_binding_layers_invalid");
  assert(sameStrs(rootFsLayers, diffIds), "oci_binding_layers_mismatch");
  const manifest = asRecord(parseStrictJson(row.manifestJson, "oci_binding_manifest_json_invalid"), "oci_binding_manifest_json_invalid");
  exactKeys(manifest, ["config", "layers", "mediaType", "schemaVersion"], "oci_binding_manifest_shape_invalid");
  assert(manifest.schemaVersion === 2 && manifest.mediaType === OCI_MANIFEST_MEDIA_TYPE, "oci_binding_manifest_shape_invalid");
  const mConfig = asRecord(manifest.config, "oci_binding_manifest_config_invalid");
  exactKeys(mConfig, ["digest", "mediaType", "size"], "oci_binding_manifest_config_invalid");
  assert(mConfig.mediaType === OCI_CONFIG_MEDIA_TYPE && mConfig.digest === configDigest && mConfig.size === configSize, "oci_binding_manifest_config_mismatch");
  assert(Array.isArray(manifest.layers) && manifest.layers.length === diffIds.length, "oci_binding_layers_mismatch");
  for (let idx = 0; idx < diffIds.length; idx++) {
    const layer = asRecord(manifest.layers[idx], "oci_binding_layers_invalid");
    exactKeys(layer, ["digest", "mediaType", "size"], "oci_binding_layers_invalid");
    assert(layer.mediaType === OCI_LAYER_TAR_MEDIA_TYPE && layer.digest === diffIds[idx], "oci_binding_layers_mismatch");
    asPosInt(layer.size, "oci_binding_layers_invalid");
  }
  return { schema: DOCKER_OCI_IMAGE_BINDING_SCHEMA, configDigest, configSize, configJson: row.configJson, manifestDigest, manifestMediaType: OCI_MANIFEST_MEDIA_TYPE, manifestSize, manifestJson: row.manifestJson, os, architecture, user, entrypoint: [...entrypoint], cmd: [...cmd], rootFsLayers: [...rootFsLayers] };
}

export function buildDockerOciImageBindingFromBlobs(input: { manifestJson: string; configJson: string; expectedConfigDigest?: string; expectedUser?: string; expectedArgv?: readonly string[] }): DockerOciImageBinding {
  const cfgBytes = Buffer.from(input.configJson, "utf8"), manBytes = Buffer.from(input.manifestJson, "utf8");
  const configDigest = "sha256:" + hash(cfgBytes), manifestDigest = "sha256:" + hash(manBytes);
  const cfg = asRecord(parseStrictJson(input.configJson, "oci_binding_config_json_invalid"), "oci_binding_config_json_invalid");
  const cfgLaunch = asRecord(cfg.config, "oci_binding_config_json_invalid");
  const diffIds = asStrList(asRecord(cfg.rootfs, "oci_binding_layers_invalid").diff_ids, "oci_binding_layers_invalid");
  return verifyDockerOciImageBinding(
    { schema: DOCKER_OCI_IMAGE_BINDING_SCHEMA, configDigest, configSize: cfgBytes.byteLength, configJson: input.configJson, manifestDigest, manifestMediaType: OCI_MANIFEST_MEDIA_TYPE, manifestSize: manBytes.byteLength, manifestJson: input.manifestJson, os: cfg.os, architecture: cfg.architecture, user: cfgLaunch.User, entrypoint: cfgLaunch.Entrypoint, cmd: cfgLaunch.Cmd, rootFsLayers: diffIds },
    { configDigest: input.expectedConfigDigest ?? configDigest, ...(input.expectedUser !== undefined ? { user: input.expectedUser } : {}), ...(input.expectedArgv !== undefined ? { argv: input.expectedArgv } : {}) },
  );
}

function parseTarHeader(hdr: Buffer): { name: string; typeflag: string; size: number } {
  const rawName = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
  const prefix = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
  const typeflag = String.fromCharCode(hdr[156]!);
  const rawJoined = (prefix ? `${prefix}/${rawName}` : rawName).replace(/^\.\//, "");
  const name = typeflag === "5" && rawJoined.endsWith("/") ? rawJoined.slice(0, -1) : rawJoined;
  assert(name.length > 0 && !name.startsWith("/") && !name.includes("\\") && !/[\x00-\x1f\x7f]/.test(name) && name.split("/").every((p) => p !== "" && p !== "." && p !== ".." && p !== ".git"), "oci_tar_member_unsafe");
  let size = 0;
  if ((hdr[124]! & 0x80) !== 0) {
    for (let i = 125; i < 136; i++) size = size * 256 + hdr[i]!;
    assert(Number.isSafeInteger(size) && size >= 0, "oci_tar_header_invalid");
  } else {
    const text = hdr.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    if (text) { assert(/^[0-7]+$/.test(text), "oci_tar_header_invalid"); size = Number.parseInt(text, 8); }
  }
  return { name, typeflag, size };
}

async function assembleTarBinding(
  sizes: Map<string, number>, readText: (name: string) => Promise<string>,
  digestLayer: (name: string) => Promise<string>, expectedConfig?: string,
): Promise<DockerOciImageBinding> {
  const layout = asRecord(parseStrictJson(await readText("oci-layout"), "oci_tar_layout_invalid"), "oci_tar_layout_invalid");
  exactKeys(layout, ["imageLayoutVersion"], "oci_tar_layout_invalid");
  assert(layout.imageLayoutVersion === "1.0.0", "oci_tar_layout_invalid");
  const index = asRecord(parseStrictJson(await readText("index.json"), "oci_tar_index_invalid"), "oci_tar_index_invalid");
  assert(index.schemaVersion === 2 && index.mediaType === OCI_INDEX_MEDIA_TYPE && Array.isArray(index.manifests) && index.manifests.length === 1, "oci_tar_index_invalid");
  const desc = asRecord(index.manifests[0], "oci_tar_index_invalid");
  if (desc.annotations !== undefined) {
    const ann = asRecord(desc.annotations, "oci_tar_index_invalid");
    assert(!Object.hasOwn(ann, "org.opencontainers.image.ref.name") && !Object.hasOwn(ann, "io.containerd.image.name"), "oci_tar_tag_refused");
  }
  const manifestDigest = asDigest(desc.digest, "oci_tar_index_invalid"), manifestSize = asPosInt(desc.size, "oci_tar_index_invalid");
  assert(desc.mediaType === OCI_MANIFEST_MEDIA_TYPE, "oci_tar_index_invalid");
  const manifestJson = await readText(`blobs/sha256/${manifestDigest.slice(7)}`);
  assert(Buffer.byteLength(manifestJson, "utf8") === manifestSize && "sha256:" + hash(Buffer.from(manifestJson, "utf8")) === manifestDigest, "oci_tar_manifest_invalid");
  const manifest = asRecord(parseStrictJson(manifestJson, "oci_tar_manifest_invalid"), "oci_tar_manifest_invalid");
  const configDigest = asDigest(asRecord(manifest.config, "oci_tar_manifest_invalid").digest, "oci_tar_manifest_invalid");
  const configPath = `blobs/sha256/${configDigest.slice(7)}`, configJson = await readText(configPath);
  const binding = buildDockerOciImageBindingFromBlobs({ manifestJson, configJson, ...(expectedConfig !== undefined ? { expectedConfigDigest: expectedConfig } : {}) });
  const dockerRaw = parseStrictJson(await readText("manifest.json"), "oci_tar_docker_manifest_invalid");
  assert(Array.isArray(dockerRaw) && dockerRaw.length === 1, "oci_tar_docker_manifest_invalid");
  const dockerRow = asRecord(dockerRaw[0], "oci_tar_docker_manifest_invalid");
  assert(dockerRow.Config === configPath && (dockerRow.RepoTags === null || (Array.isArray(dockerRow.RepoTags) && dockerRow.RepoTags.length === 0)), "oci_tar_docker_manifest_invalid");
  const layerPaths = binding.rootFsLayers.map((d) => `blobs/sha256/${d.slice(7)}`);
  assert(sameStrs(asStrList(dockerRow.Layers, "oci_tar_layers_invalid"), layerPaths), "oci_tar_layers_invalid");
  const layers = manifest.layers as unknown[];
  for (let i = 0; i < layerPaths.length; i++) {
    assert(sizes.get(layerPaths[i]!) === asRecord(layers[i], "oci_tar_layers_invalid").size, "oci_tar_layer_size_mismatch");
    assert(await digestLayer(layerPaths[i]!) === binding.rootFsLayers[i], "oci_tar_layer_digest_mismatch");
  }
  return binding;
}

/** Stream-derive an OCI image binding from a tar stream (e.g. `docker image save`) with zero disk writes,
 * hashing every `blobs/sha256/*` payload incrementally without buffering layers in RAM. */
export async function deriveDockerOciImageBindingFromTarStream(stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, expectedConfig?: string): Promise<DockerOciImageBinding> {
  const sizes = new Map<string, number>(), hashes = new Map<string, string>(), captured = new Map<string, Buffer>(), hdr = Buffer.alloc(512);
  let mode: "header" | "body" | "pad" | "eof" = "header", hdrLen = 0, remaining = 0, padRemaining = 0, totalCaptured = 0;
  let curName = "", curWant = false, curChecked = false, curParts: Buffer[] | null = null, curHash: ReturnType<typeof createHash> | null = null;
  for await (const rawChunk of stream) {
    const chunk = Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
    for (let pos = 0; pos < chunk.length && mode !== "eof";) {
      if (mode === "header") {
        const take = Math.min(512 - hdrLen, chunk.length - pos); chunk.copy(hdr, hdrLen, pos, pos + take); hdrLen += take; pos += take;
        if (hdrLen < 512) continue;
        hdrLen = 0;
        if (hdr.every((b: number) => b === 0)) { mode = "eof"; break; }
        const { name, typeflag, size } = parseTarHeader(hdr);
        padRemaining = (512 - (size % 512)) % 512;
        if (typeflag === "0" || typeflag === "\0") {
          assert(!sizes.has(name) && sizes.size < 10000, "oci_tar_duplicate_member");
          sizes.set(name, size); curName = name; remaining = size; curChecked = false; curParts = null;
          const isBlob = BLOB_PATH_RE.test(name);
          curHash = isBlob ? createHash("sha256") : null;
          curWant = size > 0 && ((name === "oci-layout" || name === "index.json" || name === "manifest.json") && size <= MAX_META || isBlob && size <= MAX_BLOB_JSON);
          if (remaining === 0 && curHash) { hashes.set(name, "sha256:" + curHash.digest("hex")); curHash = null; }
          mode = remaining > 0 ? "body" : padRemaining > 0 ? "pad" : "header";
        } else assert(typeflag === "5" && size === 0, "oci_tar_member_unsupported");
      } else if (mode === "body") {
        const take = Math.min(remaining, chunk.length - pos), slice = chunk.subarray(pos, pos + take); pos += take; remaining -= take;
        curHash?.update(slice);
        if (curWant) {
          if (!curChecked) { curChecked = true; if (curName.startsWith("blobs/sha256/") && slice[0] !== 0x7b) curWant = false; else curParts = []; }
          if (curWant) { totalCaptured += slice.length; assert(totalCaptured <= MAX_META, "oci_tar_metadata_limit"); curParts!.push(Buffer.from(slice)); }
        }
        if (remaining === 0) {
          if (curWant && curParts) captured.set(curName, Buffer.concat(curParts));
          if (curHash) { hashes.set(curName, "sha256:" + curHash.digest("hex")); curHash = null; }
          curParts = null; mode = padRemaining > 0 ? "pad" : "header";
        }
      } else {
        const take = Math.min(padRemaining, chunk.length - pos); pos += take; padRemaining -= take;
        if (padRemaining === 0) mode = "header";
      }
    }
  }
  assert(mode === "eof" || (mode === "header" && hdrLen === 0), "oci_tar_truncated");
  return assembleTarBinding(sizes, async (n) => { const b = captured.get(n); assert(b, "oci_tar_member_missing"); return b.toString("utf8"); }, async (n) => { const d = hashes.get(n); assert(d, "oci_tar_layer_digest_mismatch"); return d; }, expectedConfig);
}

export const deriveDockerOciImageBindingFromTarBytes = (bytes: Uint8Array, expectedConfig?: string): Promise<DockerOciImageBinding> => deriveDockerOciImageBindingFromTarStream([bytes], expectedConfig);

export async function deriveDockerOciImageBindingFromTarFile(tarPath: string, expectedConfig?: string, expectedTarSha256?: string): Promise<DockerOciImageBinding> {
  if (expectedTarSha256 !== undefined) assert(rawDigest(expectedTarSha256), "oci_tar_pin_invalid");
  const handle = await privateFile(tarPath, MAX_TAR);
  const readAt = async (offset: number, length: number): Promise<Buffer> => {
    const out = Buffer.alloc(length);
    for (let done = 0; done < length;) { const { bytesRead } = await handle.read(out, done, length - done, offset + done); assert(bytesRead > 0, "oci_tar_short_read"); done += bytesRead; }
    return out;
  };
  const hashRange = async (start: number, length: number): Promise<string> => {
    const h = createHash("sha256"), buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, length)));
    for (let done = 0; done < length;) { const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, length - done), start + done); assert(bytesRead > 0, "oci_tar_short_read"); h.update(buf.subarray(0, bytesRead)); done += bytesRead; }
    return h.digest("hex");
  };
  try {
    const before = await handle.stat({ bigint: true }), totalSize = Number(before.size);
    assert(Number.isSafeInteger(totalSize) && totalSize >= 1024 && totalSize % 512 === 0, "oci_tar_invalid");
    if (expectedTarSha256 !== undefined) assert(await hashRange(0, totalSize) === expectedTarSha256, "oci_tar_pin_mismatch");
    const members = new Map<string, { offset: number; size: number }>(), sizes = new Map<string, number>();
    for (let offset = 0; offset + 512 <= totalSize;) {
      const hdr = await readAt(offset, 512);
      if (hdr.every((b: number) => b === 0)) break;
      const { name, typeflag, size } = parseTarHeader(hdr), dataOffset = offset + 512, padded = Math.ceil(size / 512) * 512;
      assert(dataOffset + padded <= totalSize && members.size < 10000, "oci_tar_invalid");
      if (typeflag === "0" || typeflag === "\0") { assert(!members.has(name), "oci_tar_duplicate_member"); members.set(name, { offset: dataOffset, size }); sizes.set(name, size); }
      else assert(typeflag === "5" && size === 0, "oci_tar_member_unsupported");
      offset = dataOffset + padded;
    }
    const binding = await assembleTarBinding(sizes, async (n) => { const e = members.get(n); assert(e && e.size > 0 && e.size <= MAX_META, "oci_tar_member_missing"); return (await readAt(e.offset, e.size)).toString("utf8"); }, async (n) => { const e = members.get(n); assert(e, "oci_tar_layer_digest_mismatch"); return "sha256:" + await hashRange(e.offset, e.size); }, expectedConfig);
    const after = await handle.stat({ bigint: true });
    assert(before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs, "oci_tar_changed_during_read");
    return binding;
  } finally { await handle.close(); }
}

export const ociImageBindingName = (configDigest: string): string => "oci-image-binding-" + asDigest(configDigest, "oci_binding_config_digest_invalid").slice(7);
export const ociImageBindingFilename = (configDigest: string): string => ociImageBindingName(configDigest) + ".json";

export async function readDockerOciImageBinding(resourceDirectory: string, configDigest: string): Promise<DockerOciImageBinding | null> {
  await privateDirectory(resourceDirectory);
  const path = join(resourceDirectory, ociImageBindingFilename(configDigest));
  try {
    const raw = await readPrivateText(path, MAX_META);
    const verified = verifyDockerOciImageBinding(parseStrictJson(raw, "oci_binding_json_invalid"), { configDigest });
    assert(raw === JSON.stringify(verified) + "\n", "oci_binding_canonical_mismatch");
    return verified;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

export async function writeDockerOciImageBinding(resourceDirectory: string, binding: DockerOciImageBinding): Promise<{ path: string; relativePath: string; status: "created" | "reused" }> {
  const verified = verifyDockerOciImageBinding(binding, { configDigest: binding.configDigest });
  const name = ociImageBindingName(verified.configDigest), path = join(resourceDirectory, name + ".json");
  try { const created = await createJSON(resourceDirectory, name, verified); return { path, relativePath: created.relativePath, status: "created" }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    assert(await readPrivateText(path, MAX_META) === JSON.stringify(verified) + "\n", "oci_image_binding_conflict");
    return { path, relativePath: name + ".json", status: "reused" };
  }
}

export function verifyDaemonImageForSpec(input: {
  storeMode: DockerStoreMode; canonicalImageId: string; binding: DockerOciImageBinding | null; daemonImage: unknown; expectedLaunch?: { user: string; argv: readonly string[] };
}): VerifiedDockerImageIdentity {
  const canonicalImageId = asDigest(input.canonicalImageId, "docker_image_id_invalid");
  const img = asRecord(input.daemonImage, "docker_image_inspect_invalid");
  if (input.storeMode === DOCKER_STORE_CLASSIC) {
    assert(img.Id === canonicalImageId, "classic_daemon_image_id_mismatch");
    assert(img.Descriptor === undefined || img.Descriptor === null, "classic_daemon_unexpected_oci_descriptor");
    return { storeMode: DOCKER_STORE_CLASSIC, canonicalImageId, daemonImageId: canonicalImageId, binding: null };
  }
  assert(input.binding !== null, "containerd_image_binding_required");
  const binding = verifyDockerOciImageBinding(input.binding, { configDigest: canonicalImageId, ...(input.expectedLaunch ? { user: input.expectedLaunch.user, argv: input.expectedLaunch.argv } : {}) });
  assert(img.Id === binding.manifestDigest, "containerd_daemon_image_id_mismatch");
  const desc = asRecord(img.Descriptor, "containerd_daemon_descriptor_missing");
  assert(desc.mediaType === OCI_MANIFEST_MEDIA_TYPE && desc.digest === binding.manifestDigest && desc.size === binding.manifestSize, "containerd_daemon_descriptor_mismatch");
  assert(img.Os === binding.os && img.Architecture === binding.architecture, "containerd_daemon_platform_mismatch");
  const cfg = asRecord(img.Config, "containerd_daemon_config_missing");
  assert(cfg.User === binding.user && sameStrs(asStrList(cfg.Entrypoint, "containerd_daemon_launch_mismatch"), binding.entrypoint) && sameStrs(asStrList(cfg.Cmd, "containerd_daemon_launch_mismatch"), binding.cmd), "containerd_daemon_launch_mismatch");
  const rootfs = asRecord(img.RootFS, "containerd_daemon_rootfs_missing");
  assert(rootfs.Type === "layers" && sameStrs(asStrList(rootfs.Layers, "containerd_daemon_layers_mismatch"), binding.rootFsLayers), "containerd_daemon_layers_mismatch");
  return { storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId, daemonImageId: binding.manifestDigest, binding };
}

export function canonicalContainerConfigDigest(containerConfig: unknown, identity: VerifiedDockerImageIdentity): string {
  const cfg = asRecord(containerConfig, "container_config_invalid");
  assert(cfg.Image === identity.daemonImageId, "container_config_image_mismatch");
  return identity.storeMode === DOCKER_STORE_CLASSIC ? canonicalDigest(cfg) : canonicalDigest({ ...cfg, Image: identity.canonicalImageId });
}

export function assertContainerMatchesSpecImage(row: unknown, identity: VerifiedDockerImageIdentity, expectedConfigurationDigest: string, errorCode: string): void {
  const container = asRecord(row, errorCode);
  assert(container.Image === identity.daemonImageId, errorCode);
  if (container.ImageManifestDescriptor !== undefined && container.ImageManifestDescriptor !== null) {
    assert(identity.storeMode === DOCKER_STORE_CONTAINERD && identity.binding !== null, errorCode);
    const desc = asRecord(container.ImageManifestDescriptor, errorCode);
    assert(desc.mediaType === OCI_MANIFEST_MEDIA_TYPE && desc.digest === identity.binding.manifestDigest && desc.size === identity.binding.manifestSize, errorCode);
  }
  const cfg = asRecord(container.Config, errorCode);
  assert(cfg.Image === identity.daemonImageId, errorCode);
  assert(canonicalContainerConfigDigest(cfg, identity) === expectedConfigurationDigest, errorCode);
}

/** Narrow producer/readback CLI entrypoint for gen-1 and gen-2 successor bindings. Zero side effects on import. */
export async function runDockerImageIdentityCli(argv: readonly string[]): Promise<Record<string, unknown>> {
  const opts = new Map<string, string>();
  assert(argv.length >= 2 && argv.length % 2 === 0, "docker_identity_cli_args_invalid");
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]!, v = argv[i + 1]!;
    assert(k.startsWith("--") && !opts.has(k) && v.length > 0, "docker_identity_cli_args_invalid");
    opts.set(k, v);
  }
  const action = opts.get("--action"), configDigest = asDigest(opts.get("--config-digest"), "oci_binding_config_digest_invalid");
  const resourceDir = opts.get("--resource-dir");
  assert(typeof resourceDir === "string" && isAbsolute(resourceDir) && normalize(resourceDir) === resourceDir && resourceDir !== "/", "docker_identity_cli_path_invalid");
  if (action === "bind-tar") {
    const tar = opts.get("--tar"), tarSha256 = opts.get("--tar-sha256");
    assert(typeof tar === "string" && isAbsolute(tar) && normalize(tar) === tar && tar !== "/", "docker_identity_cli_path_invalid");
    const allowed = new Set(["--action", "--tar", "--config-digest", "--resource-dir", "--tar-sha256"]);
    for (const k of opts.keys()) assert(allowed.has(k), "docker_identity_cli_args_invalid");
    const binding = await deriveDockerOciImageBindingFromTarFile(tar, configDigest, tarSha256);
    const written = await writeDockerOciImageBinding(resourceDir, binding);
    const readback = await readDockerOciImageBinding(resourceDir, configDigest);
    assert(readback !== null && canonicalDigest(readback) === canonicalDigest(binding), "oci_binding_readback_mismatch");
    const bindingSha256 = hash(await readPrivateText(written.path, MAX_META));
    return { action, status: written.status, configDigest: binding.configDigest, manifestDigest: binding.manifestDigest, manifestSize: binding.manifestSize, layerCount: binding.rootFsLayers.length, bindingFile: written.path, bindingSha256 };
  }
  assert(action === "verify-binding" && opts.size === 3 && opts.has("--config-digest") && opts.has("--resource-dir"), "docker_identity_cli_args_invalid");
  const binding = await readDockerOciImageBinding(resourceDir, configDigest);
  assert(binding !== null, "oci_binding_missing");
  const bindingFile = join(resourceDir, ociImageBindingFilename(configDigest));
  const bindingSha256 = hash(await readPrivateText(bindingFile, MAX_META));
  return { action, configDigest: binding.configDigest, manifestDigest: binding.manifestDigest, manifestSize: binding.manifestSize, layerCount: binding.rootFsLayers.length, bindingFile, bindingSha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDockerImageIdentityCli(process.argv.slice(2)).then(
    (out) => { process.stdout.write(JSON.stringify(out) + "\n"); },
    () => { process.stderr.write('{"error":"docker_image_identity_refused"}\n'); process.exitCode = 1; },
  );
}
