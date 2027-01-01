import { makeD1MigrationExecutor } from "@alchemy.run/cloudflare/D1/ApplyMigrations";
import { readMigrationRecords, runMigrations } from "@alchemy.run/sql/Migrations";
import { splitSqliteStatements } from "@alchemy.run/sql/SqlFile";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { StackSpec } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { ownHostedSchemaContext } from "../../packages/community/hosted-enrollment-store.ts";
import { selectedNetwork } from "../network.ts";
import stack, { resources } from "./alchemy.run.ts";
import { verifyStackMigrations } from "./prepare-deploy.ts";

// Collect declarations with the pinned Alchemy SDK. There is no provider,
// credentials, state store or Cloudflare client in this evaluation.
export async function plan(stage: string, configuration?: object, extraConfig?: Record<string, string>) {
  const context: Omit<StackSpec, "output"> = {
    name: stack.stackName, stage, resources: {}, actions: {}, bindings: {},
  };
  const configKey = stage === "mainnet" ? "CENTRAL_MAINNET_CONFIGURATION" : "CENTRAL_TESTNET_CONFIGURATION";
  const program = resources.pipe(
    Effect.provideService(StackContext, context),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({
      [configKey]: JSON.stringify(configuration),
      ...extraConfig,
    })),
  );
  await Effect.runPromise(program as Effect.Effect<unknown, unknown>);
  return Object.entries(context.resources).map(([id, resource]) => {
    const props = resource.Props as {
      name?: string;
      migrations?: string;
      main?: string;
      domain?: string | { name: string } | null;
      workersDev?: { enabled?: boolean; previewsEnabled?: boolean };
      env?: Record<string, unknown>;
      crons?: string[];
    };
    const vpcBindings: Record<string, { Type: string; serviceId: string }> = {};
    for (const [k, v] of Object.entries(props.env ?? {})) {
      if (v && typeof v === "object" && (v as { Type?: unknown }).Type === "Cloudflare.VpcService.VpcService") {
        vpcBindings[k] = {
          Type: "Cloudflare.VpcService.VpcService",
          serviceId: String((v as { serviceId?: unknown }).serviceId ?? ""),
        };
      }
    }
    return {
      id,
      type: resource.Type,
      name: props.name,
      migrations: props.migrations,
      main: props.main,
      domain: typeof props.domain === "string" ? props.domain : props.domain?.name,
      workersDev: props.workersDev,
      crons: props.crons,
      bindings: Object.keys(props.env ?? {}).sort(),
      vpcBindings,
    };
  });
}

async function apply(db: D1Database, dir: string) {
  const executor = makeD1MigrationExecutor(sql => Effect.tryPromise(async () => ({
    result: await db.batch(splitSqliteStatements(sql).map(statement => db.prepare(statement))),
  })));
  await Effect.runPromise(runMigrations({
    input: { dir }, stamped: {}, withExecutor: run => run(executor),
  }).pipe(Effect.provide(NodeServices.layer)));
}

export async function migrate(journal: D1Database, communities: D1Database) {
  await verifyStackMigrations();
  const dir = "./central/stack/migrations/registrar";
  await apply(journal, dir);
  await apply(communities, "./central/migrations");
  const records = await Effect.runPromise(readMigrationRecords(dir).pipe(Effect.provide(NodeServices.layer)));
  return ownHostedSchemaContext({
    schema: "pirate.hosted-schema-alchemy/1", table: "__alchemy_migrations",
    migrations: records.map(({ name, hash }) => ({ name, hash })),
  });
}

export async function migratePublishingDb(publishing: D1Database) {
  await verifyStackMigrations();
  await apply(publishing, "./central/stack/migrations/publishing");
}

export async function migrateSharedStack(dbs: {
  journal: D1Database;
  communities: D1Database;
  availability: D1Database;
  publishing: D1Database;
  recognition: D1Database;
}) {
  const schemaContext = await migrate(dbs.journal, dbs.communities);
  await apply(dbs.availability, "./central/stack/migrations/availability");
  await apply(dbs.publishing, "./central/stack/migrations/publishing");
  await apply(dbs.recognition, "./central/stack/migrations/recognition");
  selectedNetwork("testnet");
  return schemaContext;
}
