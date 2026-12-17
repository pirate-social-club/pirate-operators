// Lab only. The disposable test client of the custody command. Its first argument
// is JSON from the lab fixture: one synthetic store file, the test's own folder
// and any shorter limits. Only the separate tmpfs proof has a null parent.
import { readFile, writeFile } from "node:fs/promises";
import { main, type Lab } from "../../harness/launch-key-custody.ts";

const [setup, ...argv] = process.argv.slice(2);
const { store: storeFile, parent, limits } = JSON.parse(setup!) as { store: string; parent: string | null; limits?: Lab["limits"] };

await main(argv, process.env, {
  parent, limits,
  async open(site, env) {
    await writeFile(storeFile + ".opened", JSON.stringify({ site, env: Object.keys(env).sort() }), { flag: "wx" });
    const store = JSON.parse(await readFile(storeFile, "utf8")) as Record<string, string>;
    return async (at) => {
      const value = store[JSON.stringify([at.projectId, at.environment, at.secretPath, at.secretName])];
      if (value === undefined) throw new Error("synthetic secret missing");
      if (value === "never") await new Promise(() => setInterval(() => {}, 1000));
      return value;
    };
  },
});
