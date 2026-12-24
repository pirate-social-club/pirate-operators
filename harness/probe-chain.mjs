// Never merge. The chain answers each request of the activation test after 100 ms.
import { readFileSync, writeFileSync } from "node:fs";
const file = "test/linux-web2-community-activation-e2e.test.ts", mark = "      const upstream = await fetch(anvilRpcUrl, {";
const text = readFileSync(file, "utf8");
if (text.split(mark).length !== 2) throw Error("mark");
writeFileSync(file, text.replace(mark, "      await new Promise((done) => setTimeout(done, 100));\n" + mark));
