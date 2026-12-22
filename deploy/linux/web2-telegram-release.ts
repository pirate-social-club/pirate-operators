/** Opt-in Linux Web2 signup-free Telegram release policy, graph wiring, and
 * private secret custody enforcement. Kept separate from private-practice
 * release wiring so Telegram remains an explicit operator opt-in. */
import assert from "node:assert/strict";
import { lstat, mkdir, readdir, statfs } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { STUDY_SPEECH_ENDPOINT } from "../../packages/study/speech-transcriber.ts";
import { telegramId } from "../../packages/telegram/contracts.ts";
import { parseSpeechAdmissionPolicy } from "../../services/study-speech-admission.ts";
import { privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import type { NativeGraph } from "./full-native-config.ts";
import { LINUX_RAMFS_MAGIC, LINUX_TMPFS_MAGIC } from "./web2-pirate-names-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export type Web2TelegramSpeechPolicy =
  | { mode: "community-speech-service" }
  | {
      mode: "direct-endpoint";
      apiKeyFile: string;
      endpoint?: string;
    };

export type Web2TelegramPolicySelection =
  | {
      schema: "pirate.web2-telegram-policy/1";
      enabled: false;
    }
  | {
      schema: "pirate.web2-telegram-policy/1";
      enabled: true;
      mode: "wizard-managed";
      stateRoot: string;
      speech?: Web2TelegramSpeechPolicy;
      apiOrigin?: string;
      selectedPostFile?: string;
      referenceAudioFile?: string;
    }
  | {
      schema: "pirate.web2-telegram-policy/1";
      enabled: true;
      mode?: "static";
      stateRoot: string;
      botId: string;
      generation: number;
      botTokenFile: string;
      webhookSecretFile: string;
      speech?: Web2TelegramSpeechPolicy;
      apiOrigin?: string;
      selectedPostFile?: string;
      referenceAudioFile?: string;
    };

/** What an operator supplies to add Wizard-managed Telegram in an upgrade. The
 * folder is derived. If it is named here too, it must be the derived one. */
export interface Web2TelegramOptIn {
  mode: "wizard-managed";
  stateRoot?: string;
}

const SECRET_LITERAL_FIELDS = new Set([
  "botToken",
  "webhookSecret",
  "apiKey",
  "elevenLabsApiKey",
  "token",
  "secret",
]);

const ENABLED_POLICY_KEYS = new Set([
  "schema",
  "enabled",
  "mode",
  "stateRoot",
  "botId",
  "generation",
  "botTokenFile",
  "webhookSecretFile",
  "speech",
  "apiOrigin",
  "selectedPostFile",
  "referenceAudioFile",
]);

const WIZARD_MANAGED_POLICY_KEYS = new Set([
  "schema",
  "enabled",
  "mode",
  "stateRoot",
  "speech",
  "apiOrigin",
  "selectedPostFile",
  "referenceAudioFile",
]);

const DISABLED_POLICY_KEYS = new Set(["schema", "enabled"]);
const DIRECT_SPEECH_KEYS = new Set(["mode", "apiKeyFile", "endpoint"]);
const SERVICE_SPEECH_KEYS = new Set(["mode"]);

function assertPlainObject(
  value: unknown,
  code: string,
): asserts value is Record<string, unknown> {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    code,
  );
}

function assertPrivatePath(value: unknown, code: string): asserts value is string {
  assert(
    typeof value === "string" &&
      value.startsWith("/") &&
      value.length > 1 &&
      value.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      !value.split("/").includes(".."),
    code,
  );
}

function assertHttpsOrigin(value: unknown, code: string): string {
  assert(typeof value === "string" && value.length > 0, code);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(code);
  }
  assert(
    url.protocol === "https:" &&
      url.origin === value &&
      !url.username &&
      !url.password,
    code,
  );
  return url.origin;
}

function assertHttpsEndpoint(value: unknown, code: string): URL {
  assert(typeof value === "string" && value.length > 0, code);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(code);
  }
  assert(
    url.protocol === "https:" && !url.username && !url.password,
    code,
  );
  return url;
}

function assertClosedKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
) {
  for (const key of Object.keys(record)) {
    assert(
      !SECRET_LITERAL_FIELDS.has(key),
      "web2_telegram_policy_secret_literal_refused",
    );
    assert(allowed.has(key), `web2_telegram_policy_unknown_field:${key}`);
  }
}

export function validateWeb2TelegramPolicy(
  selection: Web2TelegramPolicySelection,
): void {
  assertPlainObject(selection, "web2_telegram_policy_invalid");
  const raw = selection as unknown as Record<string, unknown>;
  assert(
    raw.schema === "pirate.web2-telegram-policy/1" &&
      typeof raw.enabled === "boolean",
    "web2_telegram_policy_invalid",
  );
  if (!selection.enabled) {
    assertClosedKeys(raw, DISABLED_POLICY_KEYS);
    return;
  }
  const wizardManaged = selection.mode === "wizard-managed";
  assert(
    selection.mode === undefined ||
      selection.mode === "static" ||
      selection.mode === "wizard-managed",
    "web2_telegram_policy_invalid",
  );
  assertClosedKeys(
    raw,
    wizardManaged ? WIZARD_MANAGED_POLICY_KEYS : ENABLED_POLICY_KEYS,
  );
  assertPrivatePath(selection.stateRoot, "web2_telegram_state_root_invalid");
  if (!wizardManaged) {
    try {
      telegramId(selection.botId);
    } catch {
      throw new Error("web2_telegram_bot_id_invalid");
    }
    assert(
      Number.isSafeInteger(selection.generation) && selection.generation > 0,
      "web2_telegram_generation_invalid",
    );
    assertPrivatePath(
      selection.botTokenFile,
      "web2_telegram_bot_token_file_invalid",
    );
    assertPrivatePath(
      selection.webhookSecretFile,
      "web2_telegram_webhook_secret_file_invalid",
    );
    assert(
      selection.botTokenFile !== selection.webhookSecretFile,
      "web2_telegram_secret_files_must_be_distinct",
    );
  }
  if (selection.apiOrigin !== undefined) {
    assertHttpsOrigin(selection.apiOrigin, "web2_telegram_api_origin_invalid");
  }
  if (selection.selectedPostFile !== undefined) {
    assertPrivatePath(
      selection.selectedPostFile,
      "web2_telegram_selected_post_file_invalid",
    );
  }
  if (selection.referenceAudioFile !== undefined) {
    assert(
      selection.selectedPostFile !== undefined,
      "web2_telegram_reference_requires_selected_post",
    );
    assertPrivatePath(
      selection.referenceAudioFile,
      "web2_telegram_reference_audio_file_invalid",
    );
  }
  if (selection.speech !== undefined) {
    assertPlainObject(selection.speech, "web2_telegram_speech_policy_invalid");
    const speechRaw = selection.speech as unknown as Record<string, unknown>;
    if (speechRaw.mode === "community-speech-service") {
      assertClosedKeys(speechRaw, SERVICE_SPEECH_KEYS);
    } else if (speechRaw.mode === "direct-endpoint") {
      assertClosedKeys(speechRaw, DIRECT_SPEECH_KEYS);
      assertPrivatePath(
        speechRaw.apiKeyFile,
        "web2_telegram_speech_api_key_file_invalid",
      );
      if (!wizardManaged) {
        assert(
          speechRaw.apiKeyFile !== selection.botTokenFile &&
            speechRaw.apiKeyFile !== selection.webhookSecretFile,
          "web2_telegram_secret_files_must_be_distinct",
        );
      }
      if (speechRaw.endpoint !== undefined) {
        assertHttpsEndpoint(
          speechRaw.endpoint,
          "web2_telegram_speech_endpoint_invalid",
        );
      }
    } else {
      throw new Error("web2_telegram_speech_policy_invalid");
    }
  }
}

export function assertNoDirectTelegramGraphBindings(
  graph: Pick<
    NativeGraph,
    "stateRoots" | "requiredRoles" | "applicationBindings" | "secretBindings" | "actors"
  >,
): void {
  assert(
    !Object.hasOwn(graph.stateRoots, "telegram") &&
      !graph.requiredRoles.includes("telegram") &&
      !graph.applicationBindings.some((b) => b.name.startsWith("TELEGRAM_")) &&
      !graph.secretBindings.some((b) => b.name.startsWith("TELEGRAM_")) &&
      !graph.actors.some((actor) =>
        actor.bindings.some((b) => b.name.startsWith("TELEGRAM_")),
      ),
    "web2_telegram_direct_graph_binding_refused",
  );
}

function pathsOverlap(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  const ab = relative(left, right);
  const ba = relative(right, left);
  const contained = (rel: string) =>
    rel === "" ||
    (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/"));
  return contained(ab) || contained(ba);
}

export function applyWeb2TelegramToGraph(
  baseGraph: NativeGraph,
  selection?: Web2TelegramPolicySelection,
): { graph: NativeGraph; telegramEnabled: boolean; communitySpeech: boolean } {
  assertNoDirectTelegramGraphBindings(baseGraph);
  const graph = structuredClone(baseGraph);
  if (!selection) {
    return { graph, telegramEnabled: false, communitySpeech: false };
  }
  validateWeb2TelegramPolicy(selection);
  if (!selection.enabled) {
    return { graph, telegramEnabled: false, communitySpeech: false };
  }

  const wizardManaged = selection.mode === "wizard-managed";
  const effectiveApiOrigin = selection.apiOrigin ?? "https://api.telegram.org";
  if (!wizardManaged) {
    assert(
      graph.allowedOrigins.includes(effectiveApiOrigin),
      "web2_telegram_api_origin_not_allowed",
    );
  }
  assert(
    !Object.values(graph.stateRoots).some((existing) =>
      pathsOverlap(existing, selection.stateRoot),
    ),
    "web2_telegram_state_root_collision",
  );

  const speech: Web2TelegramSpeechPolicy = selection.speech ?? {
    mode: "community-speech-service",
  };
  if (speech.mode === "direct-endpoint") {
    assert(
      !graph.applicationBindings.some(
        (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      ),
      "elevenlabs_key_must_stay_in_host_speech_vault",
    );
    assert(
      !graph.secretBindings.some(
        (entry) => entry.name === "ALIGNMENT_ELEVENLABS_API_KEY",
      ),
      "web2_telegram_speech_binding_collision",
    );
    const speechUrl = assertHttpsEndpoint(
      speech.endpoint ?? STUDY_SPEECH_ENDPOINT,
      "web2_telegram_speech_endpoint_invalid",
    );
    assert(
      graph.allowedOrigins.includes(speechUrl.origin),
      "web2_telegram_speech_origin_not_allowed",
    );
  }

  graph.stateRoots = {
    ...graph.stateRoots,
    telegram: selection.stateRoot,
  };
  graph.requiredRoles = [...new Set([...graph.requiredRoles, "telegram"])];
  graph.applicationBindings = [
    ...graph.applicationBindings,
    ...(wizardManaged
      ? [{ name: "TELEGRAM_WIZARD_MANAGED", text: "1" }]
      : [
          { name: "TELEGRAM_BOT_ID", text: selection.botId },
          { name: "TELEGRAM_BOT_GENERATION", text: String(selection.generation) },
        ]),
    ...(selection.apiOrigin
      ? [{ name: "TELEGRAM_API_ORIGIN", text: selection.apiOrigin }]
      : []),
    ...(selection.selectedPostFile
      ? [{ name: "TELEGRAM_SELECTED_POST_JSON", file: selection.selectedPostFile }]
      : []),
    ...(selection.referenceAudioFile
      ? [
          {
            name: "TELEGRAM_REFERENCE_AUDIO_JSON",
            file: selection.referenceAudioFile,
          },
        ]
      : []),
    ...(speech.mode === "direct-endpoint" && speech.endpoint
      ? [{ name: "TELEGRAM_SPEECH_ENDPOINT", text: speech.endpoint }]
      : []),
  ];
  graph.secretBindings = [
    ...graph.secretBindings,
    ...(wizardManaged
      ? []
      : [
          { name: "TELEGRAM_BOT_TOKEN", path: selection.botTokenFile },
          { name: "TELEGRAM_WEBHOOK_SECRET", path: selection.webhookSecretFile },
        ]),
    ...(speech.mode === "direct-endpoint"
      ? [{ name: "ALIGNMENT_ELEVENLABS_API_KEY", path: speech.apiKeyFile }]
      : []),
  ];

  return {
    graph,
    telegramEnabled: true,
    communitySpeech: speech.mode === "community-speech-service",
  };
}

/** The policy part for a bot that the owner connects in the Wizard. */
export function wizardManagedTelegram(stateRoot: string) {
  return {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot,
  } as const satisfies Web2TelegramPolicySelection;
}

type TelegramSuccessor = Pick<
  Web2RuntimeBindingPolicy,
  | "graph"
  | "target"
  | "nativeRuntimeDirectory"
  | "privatePractice"
  | "privatePracticeTemplate"
>;
const VOLATILE_ROOTS = ["/run", "/var/run", "/dev/shm"];

/** The folder that setup makes for a new site (web2-host-setup/release.py). An
 * upgrade uses the same one, so nobody chooses it. It must be new to the
 * policy, and the serving container must have `<state>/data` itself as a
 * writable mount, with no other mount in the way. */
function addedTelegramStateRoot(successor: TelegramSuccessor): string {
  const { target } = successor;
  assert(
    resolve(target.stateRoot) === target.stateRoot && target.stateRoot !== "/",
    "web2_telegram_state_root_invalid",
  );
  const data = join(target.stateRoot, "data");
  const stateRoot = join(data, "telegram");
  const within = (root: string, path: string) =>
    path === root || path.startsWith(root + "/");
  assert(
    !VOLATILE_ROOTS.some((root) => within(root, stateRoot)),
    "web2_telegram_state_root_volatile",
  );
  const practice =
    successor.privatePractice ?? successor.privatePracticeTemplate;
  const taken = [
    ...Object.values(successor.graph.stateRoots),
    successor.nativeRuntimeDirectory,
    practice?.learning?.karaokeOperator.stateRoot,
    practice?.dance?.rendererStateRoot,
  ].filter((root) => root !== undefined);
  assert(
    !taken.some((root) => pathsOverlap(root, stateRoot)),
    "web2_telegram_state_root_collision",
  );
  const mounts =
    target.containers
      .find(({ ingress }) => ingress)
      ?.mounts.filter((mount) => pathsOverlap(mount.target, stateRoot)) ?? [];
  assert(
    target.allowedWritableRoots.some((root) => within(root, data)) &&
      mounts.length === 1 &&
      mounts[0]!.source === data &&
      mounts[0]!.target === data &&
      mounts[0]!.readOnly === false,
    "web2_telegram_state_root_unwritable",
  );
  return stateRoot;
}

/** Add Telegram to an installation that does not have it. */
export function telegramUpgradeSelection(
  prior: Pick<Web2RuntimeBindingPolicy, "telegram">,
  successor: TelegramSuccessor,
  optIn: Web2TelegramOptIn,
) {
  assertPlainObject(optIn, "web2_telegram_selection_invalid");
  assert(
    Object.keys(optIn).every((key) => key === "mode" || key === "stateRoot") &&
      optIn.mode === "wizard-managed",
    "web2_telegram_selection_invalid",
  );
  // An enabled bot is inherited unchanged. This never replaces or moves one.
  assert(!prior.telegram?.enabled, "web2_telegram_already_enabled");
  const stateRoot = addedTelegramStateRoot(successor);
  assert(
    !Object.hasOwn(optIn, "stateRoot") || optIn.stateRoot === stateRoot,
    "web2_telegram_state_root_not_derived",
  );
  const selection = wizardManagedTelegram(stateRoot);
  validateWeb2TelegramPolicy(selection);
  return selection;
}

/** The checks that need the disk, for an upgrade that adds Telegram. Nothing is
 * written. `<state>/data` must be private and survive a restart. The Telegram
 * folder may be absent or empty, or hold only this community's own Telegram
 * storage, which stays behind when an earlier upgrade was rolled back.
 * Returns the folder, or undefined if this upgrade does not add Telegram. */
export async function checkAddedTelegramStorage(
  prior: Pick<Web2RuntimeBindingPolicy, "telegram">,
  successor: TelegramSuccessor & Pick<Web2RuntimeBindingPolicy, "telegram">,
): Promise<string | undefined> {
  if (
    prior.telegram?.enabled ||
    !web2TelegramPolicyIsWizardManaged(successor.telegram)
  )
    return undefined;
  const stateRoot = addedTelegramStateRoot(successor);
  assert(
    successor.telegram.stateRoot === stateRoot,
    "web2_telegram_state_root_not_derived",
  );
  const data = dirname(stateRoot);
  await privateDirectory(data);
  const { type } = await statfs(data);
  assert(
    type !== LINUX_TMPFS_MAGIC && type !== LINUX_RAMFS_MAGIC,
    "web2_telegram_state_root_volatile",
  );
  try {
    await lstat(stateRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return stateRoot;
    throw error;
  }
  await privateDirectory(stateRoot);
  assert(![LINUX_TMPFS_MAGIC, LINUX_RAMFS_MAGIC].includes((await statfs(stateRoot)).type), "web2_telegram_state_root_volatile");
  // The one storage folder that workerd makes here (full-native-config.ts).
  const own = "telegram-signup-free-v1-" + successor.graph.durableScope;
  for (const entry of await readdir(stateRoot, { withFileTypes: true }))
    assert(
      entry.name === own && entry.isDirectory(),
      "web2_telegram_state_root_foreign",
    );
  return stateRoot;
}

/** An installation without Telegram has no folder for it. Create it once,
 * before the running application stops. The community's own folder is kept. */
export async function ensureAddedTelegramStateRoot(
  ...policies: Parameters<typeof checkAddedTelegramStorage>
): Promise<void> {
  const stateRoot = await checkAddedTelegramStorage(...policies);
  if (stateRoot === undefined) return;
  try {
    await mkdir(stateRoot, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  await syncDirectory(dirname(stateRoot));
}

export function web2TelegramPolicyIsWizardManaged(
  selection: Web2TelegramPolicySelection | undefined,
): selection is Extract<
  Web2TelegramPolicySelection,
  { enabled: true; mode: "wizard-managed" }
> {
  return selection?.enabled === true && selection.mode === "wizard-managed";
}

export function web2TelegramIsWizardManaged(
  graph: Pick<NativeGraph, "applicationBindings">,
): boolean {
  return graph.applicationBindings.some(
    (entry) => entry.name === "TELEGRAM_WIZARD_MANAGED" && entry.text === "1",
  );
}

export function web2TelegramUsesSpeechService(
  graph: Pick<NativeGraph, "stateRoots" | "secretBindings">,
): boolean {
  const enabled =
    typeof graph.stateRoots.telegram === "string" &&
    graph.stateRoots.telegram.length > 0;
  return (
    enabled &&
    !graph.secretBindings.some(
      (entry) => entry.name === "ALIGNMENT_ELEVENLABS_API_KEY",
    )
  );
}

async function readPrivateSecretText(path: string, maxBytes: number): Promise<string> {
  const handle = await privateFile(path, maxBytes);
  try {
    const raw = (await handle.readFile()).toString("utf8");
    return raw.replace(/\r?\n$/, "");
  } finally {
    await handle.close();
  }
}

/** Verify private file custody (canonical non-symlink 0600 file owned by the
 * current UID) and non-empty structural validity for Telegram secrets at
 * launcher startup. Never includes secret values in error messages. */
export async function verifyWeb2TelegramSecretCustody(
  graph: NativeGraph,
): Promise<void> {
  const telegramRoot = graph.stateRoots.telegram;
  if (typeof telegramRoot !== "string" || telegramRoot.length === 0) return;

  const wizardManaged = web2TelegramIsWizardManaged(graph);
  const botTokenBinding = graph.secretBindings.find(
    (entry) => entry.name === "TELEGRAM_BOT_TOKEN",
  );
  const webhookSecretBinding = graph.secretBindings.find(
    (entry) => entry.name === "TELEGRAM_WEBHOOK_SECRET",
  );
  if (wizardManaged) {
    assert(
      !botTokenBinding && !webhookSecretBinding,
      "web2_telegram_wizard_managed_static_secret_refused",
    );
    assert(
      !graph.applicationBindings.some(
        (entry) =>
          entry.name === "TELEGRAM_BOT_ID" ||
          entry.name === "TELEGRAM_BOT_GENERATION",
      ),
      "web2_telegram_wizard_managed_static_binding_refused",
    );
  } else {
    const botId = graph.applicationBindings.find(
      (entry) => entry.name === "TELEGRAM_BOT_ID",
    )?.text;
    const rawGeneration = graph.applicationBindings.find(
      (entry) => entry.name === "TELEGRAM_BOT_GENERATION",
    )?.text;
    assert(typeof botId === "string", "web2_telegram_bot_id_missing");
    try {
      telegramId(botId);
    } catch {
      throw new Error("web2_telegram_bot_id_invalid");
    }
    const generation = Number(rawGeneration);
    assert(
      typeof rawGeneration === "string" &&
        String(generation) === rawGeneration &&
        Number.isSafeInteger(generation) &&
        generation > 0,
      "web2_telegram_generation_invalid",
    );

    assert(botTokenBinding, "web2_telegram_bot_token_binding_missing");
    assert(webhookSecretBinding, "web2_telegram_webhook_secret_binding_missing");
    assert(
      botTokenBinding.path !== webhookSecretBinding.path,
      "web2_telegram_secret_files_must_be_distinct",
    );

    const botToken = await readPrivateSecretText(botTokenBinding.path, 4096);
    assert(
      botToken.startsWith(`${botId}:`) &&
        botToken.length >= botId.length + 22 &&
        !/\s/.test(botToken),
      "web2_telegram_bot_token_invalid",
    );

    const webhookSecret = await readPrivateSecretText(
      webhookSecretBinding.path,
      4096,
    );
    assert(
      /^[A-Za-z0-9_-]{32,256}$/.test(webhookSecret),
      "web2_telegram_webhook_secret_invalid",
    );
  }

  const directSpeechBinding = graph.secretBindings.find(
    (entry) => entry.name === "ALIGNMENT_ELEVENLABS_API_KEY",
  );
  if (directSpeechBinding) {
    assert(
      !graph.applicationBindings.some(
        (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      ),
      "elevenlabs_key_must_stay_in_host_speech_vault",
    );
    if (botTokenBinding && webhookSecretBinding) {
      assert(
        directSpeechBinding.path !== botTokenBinding.path &&
          directSpeechBinding.path !== webhookSecretBinding.path,
        "web2_telegram_secret_files_must_be_distinct",
      );
    }
    const speechKey = await readPrivateSecretText(
      directSpeechBinding.path,
      4096,
    );
    assert(
      speechKey.length > 0 && !/\s/.test(speechKey),
      "web2_telegram_speech_api_key_invalid",
    );
  }

  const speechAdmissionBinding = graph.applicationBindings.find(
    (entry) => entry.name === "SPEECH_ADMISSION_CONFIG",
  );
  const speechBudgetBinding = graph.applicationBindings.find(
    (entry) => entry.name === "SPEECH_BUDGET",
  );
  if (speechAdmissionBinding || speechBudgetBinding) {
    assert(
      typeof speechAdmissionBinding?.text === "string" &&
        speechBudgetBinding?.durable !== undefined,
      "web2_telegram_speech_budget_binding_incomplete",
    );
    parseSpeechAdmissionPolicy(speechAdmissionBinding.text);
  }

  for (const name of [
    "TELEGRAM_SELECTED_POST_JSON",
    "TELEGRAM_REFERENCE_AUDIO_JSON",
  ] as const) {
    const fileBinding = graph.applicationBindings.find(
      (entry) => entry.name === name,
    );
    if (fileBinding?.file) {
      const handle = await privateFile(fileBinding.file, 1024 * 1024);
      await handle.close();
    }
  }
}
