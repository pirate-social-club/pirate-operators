import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import links from "./paper-links.json" with { type: "json" };

const root = fileURLToPath(new URL("../../../../", import.meta.url));

// Compare resolved symbols. The app and kit have separate components with
// identical names, and the app barrel re-exports many of the kit's values.
function original(ts, checker, symbol) {
  if (!symbol || checker.getTypeOnlyAliasDeclaration(symbol)) return undefined;
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function storyUses(ts, checker, story, target) {
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (original(ts, checker, checker.getSymbolAtLocation(node.tagName)) === target) return true;
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(story) === "component") {
      if (original(ts, checker, checker.getSymbolAtLocation(node.initializer)) === target) return true;
    }
    return ts.forEachChild(node, visit);
  }
  return story && visit(story);
}

export function checkCatalog(directory, entries, mappings, compiler) {
  // Each catalog can run with only its own dependencies installed.
  const ts = compiler ?? createRequire(resolve(directory, "package.json"))("typescript");
  const config = resolve(directory, "tsconfig.json");
  const { config: json, error } = ts.readConfigFile(config, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  const { options } = ts.parseJsonConfigFileContent(json, ts.sys, directory, {}, config);
  const stories = entries.filter((entry) => entry.type === "story");
  const checks = Object.entries(mappings).map(([name, [source, title]]) => {
    const file = source.startsWith("@/")
      ? ts.resolveModuleName(source, config, options, ts.sys).resolvedModule?.resolvedFileName
      : resolve(directory, "../..", source);
    const paths = stories.filter((entry) => entry.title === title)
      .map((entry) => resolve(directory, entry.importPath));
    return { name, source, title, file, paths: [...new Set(paths)] };
  });
  const files = checks.flatMap(({ file, paths }) => [file, ...paths]).filter(Boolean);
  const program = ts.createProgram([...new Set(files)], { ...options, types: [], noLib: true });
  const checker = program.getTypeChecker();
  const failures = [];
  for (const { name, source, title, file, paths } of checks) {
    const module = file && program.getSourceFile(file);
    const symbol = module && checker.getSymbolAtLocation(module);
    const target = symbol && original(ts, checker, checker.getExportsOfModule(symbol)
      .find((item) => item.name === name));
    if (!target?.valueDeclaration) {
      failures.push(name + " is missing as a value export from " + source);
    } else if (!paths.length) {
      failures.push(name + " has no indexed story under " + title);
    } else if (!paths.some((path) => storyUses(ts, checker, program.getSourceFile(path), target))) {
      failures.push(title + " must use " + name + " from " + source);
    }
  }
  return failures;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const catalogs = { web: "storybook-static", "community-wizard": "dist/storybook" };
  const [app, output] = process.argv.slice(2);
  if ((app && !Object.hasOwn(catalogs, app)) || process.argv.length > 4) {
    throw new Error("Expected [web|community-wizard [build-directory]]");
  }
  const groups = { web: {}, "community-wizard": {} };
  for (const [name, mapping] of Object.entries(links)) {
    const [source] = mapping;
    const owner = source.startsWith("@/") ? "web" : /^apps\/([^/]+)\//u.exec(source)?.[1];
    if (!Object.hasOwn(groups, owner)) throw new Error(name + " has no matching catalog");
    groups[owner][name] = mapping;
  }
  for (const name of app ? [app] : Object.keys(catalogs)) {
    const directory = resolve(root, "apps", name);
    const path = resolve(output || resolve(directory, catalogs[name]), "index.json");
    const entries = Object.values(JSON.parse(readFileSync(path, "utf8")).entries);
    const failures = checkCatalog(directory, entries, groups[name]);
    if (failures.length) {
      console.error(failures.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(name + " verified " + Object.keys(groups[name]).length + " Paper links.");
    }
  }
}
