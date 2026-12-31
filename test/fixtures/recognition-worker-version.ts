// Every field that Cloudflare returned on 2026-12-31 for the first version of a
// recognition Worker with a declarative Mailbox export, with invented IDs,
// digests and code. It has no `migration_tag`, `migrations`, `containers` or
// `exports_reconciliation`. Secrets come back as names only.
const text = (name: string, value: string) => ({ name, type: "plain_text", text: value });
const secret = (name: string) => ({ name, type: "secret_text" });
const database = (name: string, id: string) => ({ name, type: "d1", database_id: id, id });

export function recognitionWorkerVersion(scriptName: string, namespaceId: string) {
  const bindings = [secret("ACRCLOUD_ACCESS_KEY"), secret("ACRCLOUD_ACCESS_SECRET"), secret("ACRCLOUD_CATALOG_TOKEN"),
    text("ACRCLOUD_HOST", "identify.example"), database("ADMISSION_DB", "00000000-0000-4000-8000-000000000011"),
    text("ALCHEMY_CLOUDFLARE_ACCOUNT_ID", "a".repeat(32)), text("ALCHEMY_PHASE", "runtime"),
    text("ALCHEMY_STACK_NAME", "fixture"), text("ALCHEMY_STAGE", "managed"), text("ALCHEMY_WORKER_NAME", scriptName),
    database("DB", "00000000-0000-4000-8000-000000000012"), { name: "JOBS", type: "queue", queue_name: scriptName + "-jobs" },
    text("MANAGED_CONFIGURATION_DIGEST", "0x" + "4".repeat(64)),
    { name: "RECOGNITION_MAILBOX", type: "durable_object_namespace", class_name: "Mailbox", namespace_id: namespaceId },
    secret("RECOGNITION_SIGNER_PRIVATE_KEY"), text("SERVICE_CONFIGURATION_TRUST_JSON", "{}")];
  return {
    annotations: { "workers/triggered_by": "upload" }, author_id: "b".repeat(32), bindings,
    compatibility_date: "2026-11-15", compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
    created_on: "2026-01-01T00:00:00.000001Z",
    env: Object.fromEntries(bindings.map(({ name, ...rest }) => [name, rest])),
    exports: { Mailbox: { type: "durable-object", storage: "sqlite" } },
    id: "00000000-0000-4000-8000-000000000002", limits: { cpu_ms: 30000 }, main_module: "recognition.mjs",
    modules: [{ name: "recognition.mjs", content_type: "application/javascript+module", content_base64: "ZXhwb3J0IHt9" }],
    number: 1, source: "api", startup_time_ms: 67, urls: [], usage_model: "standard",
  };
}
