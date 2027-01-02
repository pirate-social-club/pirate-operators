// Tier-tag conformance for app stories: the sidebar groups feature-first,
// so the tier discipline lives in story metadata, enforced here.
// - tags must carry exactly one tier tag (screen, flow, part) and may add the
//   optional "planned" tag for unmounted post-v1 stories
// - a flow-tagged story file must contain at least one play function
// - a screen- or flow-tagged meta must not disable the three page-level axe
//   rules: a route-level view, or a journey through one, owns the page
//   structure, so disabling them marks a fragment, which belongs to the part
//   tier
// - a screen or flow must not switch the accessibility addon off: no
//   `a11y.disable`, no `a11y.test: "off"`, no `globals.a11y.manual`, because
//   each skips every axe rule; and its `parameters`, `globals` and `a11y` are
//   written in place as object literals, without spreads or non-string
//   computed keys, because the check cannot rule an opt-out out of any other
//   spelling. Settings imported from another module are not read.
// - the meta must carry a title the check can read, and the title must sit in
//   the sidebar order of .storybook/preview.tsx: Feature/Tier/Name, where the
//   tier (Screens, Flows, Parts) agrees with the tag; or a shared design-system
//   group such as Components/Feedback/Name, which is always a part
// Same script convention as scripts/storybook/check-production-imports.mjs.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const TIERS = ["screen", "flow", "part"];
export const OPTIONAL_TAGS = ["planned"];
const TIER_OF_SEGMENT = { Screens: "screen", Flows: "flow", Parts: "part" };
const PAGE_RULES = ["landmark-one-main", "page-has-heading-one", "region"];

function propertyKey(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  // `["disable"]` names the same property as `disable`.
  if (ts.isComputedPropertyName(name)) return stringValue(unwrap(name.expression));
  return null;
}

function functionValue(node, callableNames) {
  if (!node) return false;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
  return ts.isIdentifier(node) && callableNames.has(node.text);
}

function exportedStoryPlay(node, callableNames) {
  if (!ts.isVariableStatement(node)) return false;
  const exported = ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  if (!exported) return false;
  return node.declarationList.declarations.some((declaration) => {
    if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) return false;
    return declaration.initializer.properties.some((property) => {
      if (ts.isMethodDeclaration(property) && propertyKey(property.name) === "play") return true;
      return ts.isPropertyAssignment(property) &&
        propertyKey(property.name) === "play" &&
        functionValue(property.initializer, callableNames);
    });
  });
}

function parse(source) {
  return ts.createSourceFile("story.stories.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function unwrap(node) {
  while (
    node &&
    (ts.isSatisfiesExpression(node) || ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
  ) node = node.expression;
  return node;
}

function stringValue(node) {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

function property(object, key) {
  const found = object.properties.find(
    (candidate) => ts.isPropertyAssignment(candidate) && propertyKey(candidate.name) === key,
  );
  return found ? unwrap(found.initializer) : null;
}

// The meta is whatever the module exports by default. A file can hold other
// objects with a `title`, fixtures above all, so the first `title:` in the
// text is not evidence. Returns undefined when there is no default export
// (a fragment, not a module) and null when the export is not an object.
function metaObject(ast) {
  const exported = ast.statements.find(
    (statement) => ts.isExportAssignment(statement) && !statement.isExportEquals,
  );
  if (!exported) return undefined;
  let value = unwrap(exported.expression);
  if (value && ts.isIdentifier(value)) {
    const name = value.text;
    value = null;
    for (const statement of ast.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
          value = unwrap(declaration.initializer);
        }
      }
    }
  }
  return value && ts.isObjectLiteralExpression(value) ? value : null;
}

function parseEvidence(ast) {
  const callableNames = new Set();
  const disabledPageRules = new Set();
  const collectCallables = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) callableNames.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && functionValue(node.initializer, callableNames)) {
      callableNames.add(node.name.text);
    }
    ts.forEachChild(node, collectCallables);
  };
  collectCallables(ast);
  let hasPlay = false;
  // The accessibility addon skips a story when `a11y.disable` is true, when
  // `a11y.test` is "off", or when the story's globals set `a11y.manual`. The
  // check can only rule that out where `parameters`, `globals` and `a11y` are
  // written in place as object literals, so any other spelling counts: a
  // shorthand or a variable, a spread, or a computed key that is not a string.
  const addonOptOuts = new Set();
  const visit = (node) => {
    if (exportedStoryPlay(node, callableNames)) hasPlay = true;
    const named =
      ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ? propertyKey(node.name) : null;
    if (named === "parameters" || named === "globals" || named === "a11y") {
      const settings = ts.isPropertyAssignment(node) ? unwrap(node.initializer) : null;
      if (!settings || !ts.isObjectLiteralExpression(settings)) {
        addonOptOuts.add(`a ${named} value the check cannot read`);
      } else if (settings.properties.some((setting) => ts.isSpreadAssignment(setting))) {
        addonOptOuts.add(`a spread into ${named}`);
      } else if (
        settings.properties.some(
          (setting) => setting.name && ts.isComputedPropertyName(setting.name) && propertyKey(setting.name) === null,
        )
      ) {
        addonOptOuts.add(`a computed key in ${named} the check cannot read`);
      } else if (named === "a11y") {
        for (const setting of settings.properties) {
          const key = setting.name ? propertyKey(setting.name) : null;
          const value = ts.isPropertyAssignment(setting) ? unwrap(setting.initializer) : null;
          if (key === "disable" && value?.kind !== ts.SyntaxKind.FalseKeyword) addonOptOuts.add("a11y.disable");
          if (key === "manual" && value?.kind !== ts.SyntaxKind.FalseKeyword) addonOptOuts.add("a11y.manual");
          if (key === "test") {
            const level = stringValue(value);
            if (level === null || level === "off") addonOptOuts.add('a11y.test "off"');
          }
        }
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      let id = null;
      let enabled = true;
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const key = propertyKey(property.name);
        if (key === "id" && ts.isStringLiteral(property.initializer)) id = property.initializer.text;
        if (key === "enabled") enabled = property.initializer.kind !== ts.SyntaxKind.FalseKeyword;
      }
      if (id && !enabled && PAGE_RULES.includes(id)) disabledPageRules.add(id);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return { hasPlay, disabledPageRules, addonOptOuts };
}

export function parseMeta(source) {
  const ast = parse(source);
  const meta = metaObject(ast);
  let title;
  let tags = null;
  let hasNonStringTag = false;
  if (meta === undefined) {
    title = /title: "([^"]+)"/.exec(source)?.[1] ?? null;
    const rawTags = /tags:\s*\[([^\]]*)\]/.exec(source)?.[1];
    if (rawTags !== undefined) {
      const items = rawTags
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      tags = [];
      for (const item of items) {
        const match = /^["']([a-z-]+)["']$/.exec(item);
        if (match) tags.push(match[1]);
        else hasNonStringTag = true;
      }
    }
  } else {
    const tagsNode = meta && property(meta, "tags");
    title = (meta && stringValue(property(meta, "title"))) || null;
    if (tagsNode && ts.isArrayLiteralExpression(tagsNode)) {
      tags = [];
      for (const element of tagsNode.elements) {
        const value = stringValue(unwrap(element));
        if (value === null) hasNonStringTag = true;
        else tags.push(value);
      }
    }
  }
  const tierTags = tags ? tags.filter((item) => TIERS.includes(item)) : [];
  const unknownTags = tags
    ? tags.filter((item) => !TIERS.includes(item) && !OPTIONAL_TAGS.includes(item))
    : [];
  const duplicateTags = tags
    ? [...new Set(tags.filter((item, index) => tags.indexOf(item) !== index))]
    : [];
  const tag =
    !hasNonStringTag && tierTags.length === 1 && !unknownTags.length && !duplicateTags.length
      ? tierTags[0]
      : !hasNonStringTag && tags?.length === 1 && !OPTIONAL_TAGS.includes(tags[0])
        ? tags[0]
        : null;
  const evidence = parseEvidence(ast);
  return {
    title,
    tag,
    tags,
    planned: Boolean(tags?.includes("planned")),
    tierTags,
    unknownTags,
    duplicateTags,
    hasNonStringTag,
    hasPlay: evidence.hasPlay,
    disablesPageRules: evidence.disabledPageRules.size > 0,
    disabledPageRules: [...evidence.disabledPageRules],
    addonOptOuts: [...evidence.addonOptOuts],
  };
}

// The sidebar order is the one list of places a story may live. Reads
// storySort.order as { name: [what is listed under it] }, or null when the
// preview source holds no such list.
export function parseSidebar(source) {
  let order = null;
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && propertyKey(node.name) === "storySort") {
      const sort = unwrap(node.initializer);
      const value = sort && ts.isObjectLiteralExpression(sort) ? property(sort, "order") : null;
      if (value && ts.isArrayLiteralExpression(value)) order = value;
    }
    if (!order) ts.forEachChild(node, visit);
  };
  visit(parse(source));
  if (!order) return null;
  const sidebar = {};
  let current = null;
  for (const element of order.elements) {
    const name = stringValue(element);
    if (name !== null) {
      current = name === "*" ? null : name;
      if (current) sidebar[current] = [];
    } else if (current && ts.isArrayLiteralExpression(element)) {
      sidebar[current] = element.elements.map(stringValue).filter((child) => child !== null);
    }
  }
  return Object.keys(sidebar).length ? sidebar : null;
}

function titleFindings(name, meta, sidebar) {
  const [group, tier, ...rest] = meta.title.split("/");
  if (!group || !tier || !rest.length) {
    return [`${name}: title "${meta.title}" must read Feature/Tier/Name`];
  }
  if (tier in TIER_OF_SEGMENT && TIER_OF_SEGMENT[tier] !== meta.tag) {
    return [`${name}: the title's tier "${tier}" disagrees with the "${meta.tag}" tag`];
  }
  if (!sidebar) return [];
  if (!Object.hasOwn(sidebar, group)) {
    return [`${name}: "${group}" is not in the sidebar order in .storybook/preview.tsx, so its stories sink below the design system`];
  }
  if (!sidebar[group].includes(tier)) {
    return [`${name}: "${tier}" is not listed under "${group}" in the sidebar order in .storybook/preview.tsx`];
  }
  if (!(tier in TIER_OF_SEGMENT) && meta.tag !== "part") {
    return [`${name}: a shared ${group} story is a fragment and must be tagged part`];
  }
  return [];
}

export function scanSources(files, sidebar = null) {
  const findings = [];
  for (const [name, source] of Object.entries(files)) {
    const meta = parseMeta(source);
    if (meta.title === null) {
      findings.push(`${name}: the default export carries no string title, so the check cannot place it`);
      continue;
    }
    if (meta.hasNonStringTag) {
      findings.push(`${name}: tags must contain string literals only`);
      continue;
    }
    if (meta.duplicateTags.length) {
      findings.push(`${name}: duplicate tag "${meta.duplicateTags[0]}"`);
      continue;
    }
    if (meta.unknownTags.length) {
      if (meta.tierTags.length === 0 && meta.tags?.length === 1) {
        findings.push(`${name}: unknown tier tag "${meta.unknownTags[0]}"`);
      } else {
        findings.push(`${name}: unknown tag "${meta.unknownTags[0]}"`);
      }
      continue;
    }
    if (meta.tierTags.length > 1) {
      findings.push(`${name}: must carry exactly one tier tag (found ${meta.tierTags.join(", ")})`);
      continue;
    }
    if (!meta.tag) {
      findings.push(`${name}: missing a tier tag (screen, flow or part)`);
      continue;
    }
    if (meta.tag === "flow" && !meta.hasPlay) {
      findings.push(`${name}: a flow-tagged story file must carry at least one play function`);
    }
    if ((meta.tag === "screen" || meta.tag === "flow") && meta.disablesPageRules) {
      findings.push(
        `${name}: a ${meta.tag} owns the page structure; disabling page-level axe rules marks a fragment, which belongs to part`,
      );
    }
    if ((meta.tag === "screen" || meta.tag === "flow") && meta.addonOptOuts.length) {
      findings.push(
        `${name}: a ${meta.tag} may not switch the accessibility addon off (${meta.addonOptOuts.join(", ")}); that skips every axe rule, which only a part may do`,
      );
    }
    findings.push(...titleFindings(name, meta, sidebar));
  }
  return findings;
}

// A preview whose order cannot be read must fail the check: skipping the title
// rules would report every title as conforming.
export function check(files, previewSource) {
  const sidebar = parseSidebar(previewSource);
  if (!sidebar) {
    return ["storySort.order could not be read from .storybook/preview.tsx, so no title can be checked"];
  }
  return scanSources(files, sidebar);
}

function walk(root, relative = "") {
  const entries = [];
  for (const name of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (name.name === "node_modules" || name.name.startsWith(".")) continue;
    const rel = relative ? `${relative}/${name.name}` : name.name;
    if (name.isDirectory()) entries.push(...walk(root, rel));
    // App-owned code copied from the reference client lives under
    // `reference/` directories in src; its stories are app stories. The
    // vendored catalog sits in test/ as `.reference` files, outside this walk.
    else if (/\.stories\.tsx$/.test(name.name)) entries.push(rel);
  }
  return entries;
}

export function main(argv) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const option = (flag) => {
    const at = argv.indexOf(flag);
    return at >= 0 && argv[at + 1] ? path.resolve(argv[at + 1]) : null;
  };
  const root = option("--root") ?? path.resolve(here, "../../src");
  const preview = option("--preview") ?? path.resolve(here, "../../.storybook/preview.tsx");
  const files = Object.fromEntries(walk(root).map((rel) => [rel, readFileSync(path.join(root, rel), "utf8")]));
  const findings = check(files, readFileSync(preview, "utf8"));
  if (findings.length) {
    console.error(`story-conformance: ${findings.length} tier violation(s):`);
    for (const finding of findings) console.error(`  ${finding}`);
    return 1;
  }
  console.log(`story-conformance: ${Object.keys(files).length} story file(s) tiered correctly`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
