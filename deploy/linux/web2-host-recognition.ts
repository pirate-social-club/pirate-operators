/** Check that the recognition profile a host is about to sign belongs to the
 * provider key that the recognition service will use. Read only: it opens the
 * named files, contacts nothing and writes nothing. The stock
 * `validateProviderBinding` decides. Its single refusal is then explained by a
 * fixed code. The access secret is not needed, so it is refused as input. */
import assert from "node:assert/strict";
import { read } from "node:fs";
import { isatty } from "node:tty";
import { promisify } from "node:util";
import { canonical, exact, hashJson, hashText, insist, object } from "../../packages/community/common.ts";
import { recognitionProfile } from "../../packages/recognition/intent.ts";
import { validateProviderBinding } from "../../packages/recognition/provider-binding.ts";
import { hash } from "./backend-state.ts";
import { readPrivateBytes, readPrivateText } from "./installed-records.ts";

const LIMIT = 16 * 1024 ** 2;
const CREDENTIAL_LIMIT = 16 * 1024;
const INVALID = "host_setup_recognition_credentials_invalid";
interface Credential { accessKey: string; host?: string }

export interface RecognitionRequest {
  /** The composed host file, or before that exists, the services file. */
  provision?: string;
  services?: string;
  binding: string;
  /** `env`, `fd:N` or `file:/absolute/path`. Never the key itself. */
  credentials: string;
}
/** Digests only. It leaves out the provider project, bucket and host. */
export interface RecognitionCheck {
  schema: "pirate.web2-host-recognition-check/1";
  checkedSha256: string;
  profileSha256: string;
  providerBindingSha256: string;
  accessKeySha256: string;
  /** False when no host was given, so only the binding's own host was used. */
  identifyHostChecked: boolean;
}

async function descriptor(fd: number) {
  assert(!isatty(fd), INVALID); // A terminal would show the key.
  const bytes = Buffer.alloc(CREDENTIAL_LIMIT + 1);
  let size = 0;
  for (;;) {
    const { bytesRead } = await promisify(read)(fd, bytes, size, bytes.length - size, null);
    size += bytesRead;
    assert(size <= CREDENTIAL_LIMIT, INVALID);
    if (bytesRead === 0) return bytes.subarray(0, size);
  }
}

async function credential(source: unknown): Promise<Credential> {
  insist(typeof source === "string", "host_setup_recognition_credentials_source_invalid");
  let value: Record<string, unknown>;
  if (source === "env") {
    const { ACRCLOUD_ACCESS_KEY: accessKey, ACRCLOUD_HOST: host } = process.env;
    value = { accessKey, ...(host === undefined ? {} : { host }) };
  } else {
    const fd = /^fd:(0|[3-9]|[1-9][0-9]{1,3})$/.exec(source)?.[1];
    insist(fd !== undefined || source.startsWith("file:/"), "host_setup_recognition_credentials_source_invalid");
    const bytes = fd === undefined ? await readPrivateBytes(source.slice(5), CREDENTIAL_LIMIT) : await descriptor(Number(fd));
    try {
      value = object(JSON.parse(bytes.toString("utf8")));
      exact(value, ["accessKey", ...(Object.hasOwn(value, "host") ? ["host"] : [])]);
    } catch {
      throw new Error(INVALID); // A JSON error can quote its input.
    } finally {
      bytes.fill(0);
    }
  }
  const { accessKey, host } = value;
  // A stray newline or quote would hash to a different, plausible digest.
  insist(typeof accessKey === "string" && /^[\x21-\x7e]{1,1024}$/.test(accessKey) && !/["']/.test(accessKey) &&
    (host === undefined || typeof host === "string"), INVALID);
  return { accessKey, ...(host === undefined ? {} : { host: host as string }) };
}

/** Pure decision, so that the digests can be tested without any file. */
export function checkRecognitionBinding(profileInput: unknown, bindingInput: unknown, credentials: Credential) {
  const profile = recognitionProfile(profileInput);
  const row = object(bindingInput);
  const host = credentials.host ?? String(row.identifyHost);
  try {
    const binding = validateProviderBinding(bindingInput, profile, { host, accessKey: credentials.accessKey, accessSecret: "" });
    return { profileSha256: profile.sha256, providerBindingSha256: profile.providerBindingSha256,
      accessKeySha256: binding.accessKeySha256, identifyHostChecked: credentials.host !== undefined };
  } catch {
    // Already refused. This only names the reason.
    const digest = row.accessKeySha256;
    throw new Error(digest === hashText(credentials.accessKey) ? "host_setup_recognition_access_key_raw_sha256"
      : digest !== hashJson({ accessKey: credentials.accessKey }) ? "host_setup_recognition_access_key_mismatch"
      : row.identifyHost !== host ? "host_setup_recognition_identify_host_mismatch"
      : row.namespace !== profile.namespace || hashJson(row) !== profile.providerBindingSha256
        ? "host_setup_recognition_profile_mismatch" : "host_setup_recognition_binding_invalid");
  }
}

/** Both places in the composed file that name the profile must agree. */
function signedProfile(input: unknown) {
  const at = (value: unknown, ...keys: string[]) => keys.reduce<unknown>((row, key) => object(row)[key], value);
  const policy = at(input, "wizard", "configuration", "policies", "recognition");
  const rows = at(input, "bindingPolicyBody", "graph", "applicationBindings");
  insist(Array.isArray(rows), "host_setup_recognition_policy_mismatch");
  const named = rows.filter(row => object(row).name === "RECOGNITION_PROFILE_JSON");
  insist(named.length === 1 && canonical(JSON.parse(String(named[0].text))) === canonical(policy),
    "host_setup_recognition_policy_mismatch");
  return policy;
}

export async function hostRecognitionCheck(request: RecognitionRequest): Promise<RecognitionCheck> {
  const row = object(request), source = Object.hasOwn(row, "provision") ? "provision" : "services";
  exact(row, [source, "binding", "credentials"]);
  const text = await readPrivateText(request[source]!, LIMIT), input = object(JSON.parse(text));
  const profile = source === "provision" ? signedProfile(input) : input.recognition;
  const binding: unknown = JSON.parse(await readPrivateText(request.binding));
  return { schema: "pirate.web2-host-recognition-check/1", checkedSha256: hash(text),
    ...checkRecognitionBinding(profile, binding, await credential(request.credentials)) };
}
