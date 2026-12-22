// Every active Paper board and part has one status in paper-boards.json. This
// reads the story sources, so it needs no Storybook build, and fails when a
// listed story does not exist.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const STATUSES = ["matches", "differs", "no story yet", "waiting for launch", "later"];

const unwrap = (node) =>
  node && (ts.isSatisfiesExpression(node) || ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
    ? unwrap(node.expression)
    : node;

/** A story file's title and story names, or undefined without a written title. */
export function readStoryFile(name, text) {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const variables = new Map();
  const exported = [];
  let meta;
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      const isExport = statement.modifiers?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword);
      for (const { name: id, initializer } of statement.declarationList.declarations) {
        if (!ts.isIdentifier(id)) continue;
        variables.set(id.text, initializer);
        if (isExport) exported.push(id.text);
      }
    } else if (ts.isExportAssignment(statement)) meta = unwrap(statement.expression);
  }
  if (meta && ts.isIdentifier(meta)) meta = unwrap(variables.get(meta.text));
  if (!meta || !ts.isObjectLiteralExpression(meta)) return undefined;
  const title = meta.properties.find(
    (item) => ts.isPropertyAssignment(item) && item.name.getText(source) === "title",
  )?.initializer;
  return title && ts.isStringLiteralLike(title) ? { title: title.text, stories: exported } : undefined;
}

export function readCatalog(directories) {
  const catalog = new Map();
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.stories\.[jt]sx?$/u.test(entry.name)) {
        const found = readStoryFile(file, readFileSync(file, "utf8"));
        if (!found) continue;
        const names = catalog.get(found.title) ?? new Set();
        for (const story of found.stories) names.add(story);
        catalog.set(found.title, names);
      }
    }
  };
  for (const directory of directories) visit(directory);
  return catalog;
}

/** A story is listed as "Title", or "Title#Export" for one story in it. */
export function checkBoards(boards, catalog) {
  const failures = [];
  const seen = new Set();
  for (const { id, board, status, stories = [], note } of boards) {
    const name = board ?? id;
    if (!board || !id) failures.push(`${name}: needs a board name and a node id`);
    if (seen.has(id)) failures.push(`${name}: node ${id} is listed twice`);
    seen.add(id);
    if (!STATUSES.includes(status)) failures.push(`${name}: unknown status "${status}"`);
    if ((status === "differs" || status === "waiting for launch") && !note)
      failures.push(`${name}: "${status}" needs a note saying what`);
    if (status === "matches" && !stories.length) failures.push(`${name}: "matches" needs a story`);
    if (status === "no story yet" && stories.length)
      failures.push(`${name}: "no story yet" cannot list a story`);
    for (const listed of stories) {
      const [title, story] = listed.split("#");
      const names = catalog.get(title);
      if (!names) failures.push(`${name}: no story file is titled "${title}"`);
      else if (story && !names.has(story)) failures.push(`${name}: "${title}" has no story ${story}`);
    }
  }
  return failures;
}

export const countByStatus = (boards) =>
  Object.fromEntries(STATUSES.map((status) => [status, boards.filter((item) => item.status === status).length]));

const app = fileURLToPath(new URL("../../", import.meta.url));
export const storyDirectories = [
  resolve(app, "src"),
  resolve(app, "node_modules/@pirate/web-solid-ui/src"),
  resolve(app, "../community-wizard/src"),
];
export const readBoards = () =>
  JSON.parse(readFileSync(new URL("./paper-boards.json", import.meta.url), "utf8")).boards;

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const boards = readBoards();
  const failures = checkBoards(boards, readCatalog(storyDirectories));
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else {
    const counts = Object.entries(countByStatus(boards)).map(([status, count]) => `${status} ${count}`);
    console.log(`${boards.length} Paper boards: ${counts.join(", ")}.`);
  }
}
