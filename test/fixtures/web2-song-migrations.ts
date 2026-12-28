import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../../deploy/linux/backend-state.ts";
import type { MigrationPlanEntry } from "../../deploy/linux/web2-append-only-migrations.ts";

// Current host setup requires both migrations even with no optional services.
export function songMigrations(names = ["0002_first_song.sql", "0033_song_engagement.sql"]): MigrationPlanEntry[] {
  return JSON.parse(execFileSync("python3", [
    "-IB", "deploy/linux/split-migrations.py", "apps/community-wizard/infra/migrations", JSON.stringify(names),
  ], { encoding: "utf8" }));
}

export async function writeSongPlan(tools: string, migrations = songMigrations(), inventory = migrations) {
  const plan = JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations });
  await writeFile(join(tools, "migration-plan.json"), plan);
  return Object.fromEntries([["migration-plan.json", hash(plan)], ...inventory.map(row => ["sql/" + row.name, row.sha256])]);
}
