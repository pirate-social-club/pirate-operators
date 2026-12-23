// Every active Paper board and part has one status in paper-boards.json. This
// checks that list against the story sources, so it needs no Storybook build.
// It fails on a listed story that is missing or renamed, a story file it cannot
// read, an empty list, an unknown status or a status without what it needs.
//
// It cannot see Paper or a rendered page. It does not know whether a board is
// missing from the list, whether a node id is the right one, or whether a story
// looks like its board. Those are only checked by reading the two side by side.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const STATUSES = ["matches", "differs", "missing feature", "no story yet", "waiting for launch", "later"];
/** These say something about a story, so they have to name one. */
const NEEDS_STORY = new Set(["matches", "differs", "waiting for launch"]);
const NEEDS_NOTE = new Set(["differs", "waiting for launch"]);
const FIELDS = new Set(["board", "id", "status", "stories", "missing", "later", "note"]);

const unwrap = (node) =>
  node && (ts.isSatisfiesExpression(node) || ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
    ? unwrap(node.expression)
    : node;

/** A story may be written out or built by a helper; a list or plain value is data. */
const isStory = ({ initializer }) => {
  const value = unwrap(initializer);
  if (!value) return false;
  return !(
    ts.isArrayLiteralExpression(value) ||
    ts.isStringLiteralLike(value) ||
    ts.isNumericLiteral(value) ||
    ts.isTemplateExpression(value) ||
    ts.isNewExpression(value) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind)
  );
};
const exportedHere = (statement) =>
  statement.modifiers?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword) ?? false;

/** A story file's title and story names, or undefined when it cannot be read. */
export function readStoryFile(name, text) {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if (source.parseDiagnostics?.length) return undefined;
  const variables = new Map();
  const exported = [];
  let meta;
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        variables.set(declaration.name.text, declaration.initializer);
        if (exportedHere(statement) && isStory(declaration)) exported.push(declaration.name.text);
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      const isDefault = statement.modifiers?.some((item) => item.kind === ts.SyntaxKind.DefaultKeyword);
      if (statement.name && exportedHere(statement) && !isDefault) exported.push(statement.name.text);
    } else if (ts.isExportAssignment(statement)) meta = unwrap(statement.expression);
  }
  if (meta && ts.isIdentifier(meta)) meta = unwrap(variables.get(meta.text));
  if (!meta || !ts.isObjectLiteralExpression(meta)) return undefined;
  const title = meta.properties.find(
    (item) => ts.isPropertyAssignment(item) && item.name.getText(source) === "title",
  )?.initializer;
  return title && ts.isStringLiteralLike(title) ? { title: title.text, stories: exported } : undefined;
}

/** Story names by title, and the story files that could not be read. */
export function readCatalog(directories) {
  const catalog = new Map();
  const unreadable = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.stories\.[jt]sx?$/u.test(entry.name)) {
        const found = readStoryFile(file, readFileSync(file, "utf8"));
        if (!found) {
          unreadable.push(file);
          continue;
        }
        const names = catalog.get(found.title) ?? new Set();
        for (const story of found.stories) names.add(story);
        catalog.set(found.title, names);
      }
    }
  };
  for (const directory of directories) visit(directory);
  return { catalog, unreadable };
}

const isFeatureList = (value) =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim());

/** Every story is listed one by one, as "Title#Export". */
export function checkBoards(boards, { catalog, unreadable = [] }) {
  const failures = unreadable.map((file) => `cannot read the story file ${file}`);
  if (!Array.isArray(boards) || !boards.length) return [...failures, "the board list is empty"];
  const seen = new Set();
  for (const entry of boards) {
    const { id, board, status, stories = [], missing, later, note } = entry;
    const name = board || id || "an entry";
    const fail = (problem) => failures.push(`${name}: ${problem}`);
    for (const field of Object.keys(entry)) if (!FIELDS.has(field)) fail(`unknown field "${field}"`);
    if (!board?.trim() || !/^[A-Za-z0-9]{1,8}(-0)?$/u.test(id ?? "")) fail("needs a board name and a node id");
    if (seen.has(id)) fail(`node ${id} is listed twice`);
    seen.add(id);
    if (!STATUSES.includes(status)) fail(`unknown status "${status}"`);
    if (NEEDS_NOTE.has(status) && !note?.trim()) fail(`"${status}" needs a note saying what`);
    for (const [field, listed] of Object.entries({ missing, later }))
      if (listed !== undefined && !isFeatureList(listed)) fail(`${field} is not a list of features`);
    if (missing !== undefined) {
      if (status === "matches") fail("a board that draws a missing feature does not match");
    } else if (status === "missing feature") fail('"missing feature" has to name it in "missing"');
    if (!Array.isArray(stories)) {
      fail("stories is not a list");
      continue;
    }
    if (NEEDS_STORY.has(status) && !stories.length) fail(`"${status}" needs a story`);
    if (status === "no story yet" && stories.length) fail('"no story yet" cannot list a story');
    if (new Set(stories).size !== stories.length) fail("lists a story twice");
    for (const listed of stories) {
      const [title, story] = String(listed).split("#");
      const names = catalog.get(title);
      if (!names) fail(`no story file is titled "${title}"`);
      else if (!story) fail(`"${listed}" does not say which story`);
      else if (!names.has(story)) fail(`"${title}" has no story ${story}`);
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
    const both = boards.filter((item) => item.status === "differs" && item.missing).length;
    console.log(`${boards.length} Paper boards: ${counts.join(", ")}.`);
    console.log(`${both} of the differs boards also draw something the app does not have.`);
  }
}
