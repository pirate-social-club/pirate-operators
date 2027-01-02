// Behavior tests for the tier-tag conformance audit script.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMeta, scanSources } from "./story-conformance.mjs";
import * as conformance from "./story-conformance.mjs";

test("parseMeta reads title, tier tag, play presence and page-rule disabling", () => {
  const meta = parseMeta(`const meta = {
  title: "Studying/Flows/Session",
  tags: ["flow"],
  parameters: { layout: "fullscreen" },
} satisfies Meta;`);
  assert.equal(meta.title, "Studying/Flows/Session");
  assert.equal(meta.tag, "flow");
  assert.equal(meta.hasPlay, false);

  const inlineOnly = parseMeta(`title: "X", tags: ["flow"], play: async () => {}`);
  assert.equal(inlineOnly.hasPlay, false);

  const exported = parseMeta(`title: "X", tags: ["flow"]
export const Ready = { play: async () => {} }`);
  assert.equal(exported.hasPlay, true);

  const fragment = parseMeta(`title: "X", tags: ["part"], rules: [
    { id: "landmark-one-main", enabled: false },
    { id: "page-has-heading-one", enabled: false },
  ]`);
  assert.equal(fragment.disablesPageRules, true);
});

test("a flow without a play function is a violation", () => {
  const findings = scanSources({ "a.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"]' });
  assert.match(findings[0], /play function/);
});

test("a screen disabling any page-level rule is a violation", () => {
  for (const rule of ["landmark-one-main", "page-has-heading-one", "region"]) {
    const findings = scanSources({
      "a.stories.tsx": `title: "X/Screens/Y", tags: ["screen"], rules: [{ id: "${rule}", enabled: false }]`,
    });
    assert.match(findings[0], /fragment/);
  }
});

test("comments, prose, null and unrelated play properties do not count as play evidence", () => {
  const findings = scanSources({
    "comment.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"]\n// play: async () => {}',
    "prose.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"], note: "play: async () => {}"',
    "null.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"]\nexport const Ready = { play: null }',
    "unrelated.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"]\nconst helper = { play: async () => {} }',
  });
  assert.equal(findings.length, 4);
  for (const finding of findings) assert.match(finding, /play function/);
});

test("an exported story may use a named callable play handler", () => {
  const findings = scanSources({
    "named.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"]\nconst interact = async () => {}\nexport const Ready = { play: interact }',
  });
  assert.deepEqual(findings, []);
});

test("a flow with a play function and a part pass clean", () => {
  assert.deepEqual(
    scanSources({
      "flow.stories.tsx": 'title: "X/Flows/Y", tags: ["flow"]\nexport const Ready = { play: async () => {} }',
      "part.stories.tsx": 'title: "X/Parts/Y", tags: ["part"]',
    }),
    [],
  );
});

test("missing or unknown tier tags are violations", () => {
  const findings = scanSources({
    "none.stories.tsx": 'title: "X/Flows/Y"',
    "odd.stories.tsx": 'title: "X/Z/Y", tags: ["widget"]',
  });
  assert.equal(findings.length, 2);
  assert.match(findings[0], /missing a tier tag/);
  assert.match(findings[1], /unknown tier tag/);
});

test("planned may be combined with exactly one tier tag, never alone or with unknown/duplicate tags", () => {
  assert.deepEqual(
    scanSources(
      {
        "screen.stories.tsx": `const meta = { title: "Studying/Screens/Route", tags: ["screen", "planned"] } satisfies Meta; export default meta;`,
        "flow.stories.tsx": `const meta = { title: "Studying/Flows/Lesson", tags: ["planned", "flow"] } satisfies Meta; export default meta;\n${play}`,
        "part.stories.tsx": `const meta = { title: "Studying/Parts/Surface", tags: ["part", "planned"] } satisfies Meta; export default meta;`,
      },
      sidebar(),
    ),
    [],
  );
  const meta = parseMeta(`const meta = { title: "Studying/Screens/Route", tags: ["screen", "planned"] } satisfies Meta; export default meta;`);
  assert.equal(meta.tag, "screen");
  assert.equal(meta.planned, true);

  const findings = scanSources(
    {
      "planned-only.stories.tsx": `const meta = { title: "Studying/Screens/Route", tags: ["planned"] } satisfies Meta; export default meta;`,
      "two-tiers.stories.tsx": `const meta = { title: "Studying/Screens/Route", tags: ["screen", "flow"] } satisfies Meta; export default meta;`,
      "extra-unknown.stories.tsx": `const meta = { title: "Studying/Screens/Route", tags: ["screen", "widget"] } satisfies Meta; export default meta;`,
      "duplicate.stories.tsx": `const meta = { title: "Studying/Screens/Route", tags: ["screen", "planned", "planned"] } satisfies Meta; export default meta;`,
      "non-string.stories.tsx": `const t = "planned"; const meta = { title: "Studying/Screens/Route", tags: ["screen", t] } satisfies Meta; export default meta;`,
    },
    sidebar(),
  );
  assert.equal(findings.length, 5);
  assert.match(findings[0], /missing a tier tag/);
  assert.match(findings[1], /exactly one tier tag/);
  assert.match(findings[2], /unknown tag "widget"/);
  assert.match(findings[3], /duplicate tag "planned"/);
  assert.match(findings[4], /string literals only/);
});

// The title half of the check. Ways it could mislead, written down before the
// code:
// 1. it reads the first `title: "..."` in the file, which can be a fixture's
//    title and not the meta's;
// 2. a file whose meta has no readable title is skipped without a word;
// 3. a title's tier disagrees with the tag and passes;
// 4. a title outside the sidebar order passes and sinks below the design system;
// 5. a shared design-system title is tagged as a screen or a flow and passes;
// 6. the sidebar order cannot be read and the title rules quietly switch off.
const sidebar = () =>
  conformance.parseSidebar(`const preview = { parameters: { options: { storySort: {
  order: [
    "Studying", ["Screens", "Flows", "Parts"],
    "Components", ["Feedback", "Data Display"],
    "*",
  ],
} } } };
export default preview;`);

const play = "export const Ready = { play: async () => {} };";
const story = (title, tag, extra = "") => `const fixture = { title: "A song name", tags: ["pop"] };
const meta = { ${title === null ? "" : `title: "${title}", `}tags: ["${tag}"] } satisfies Meta<typeof Page>;
export default meta;
${extra}`;

test("the sidebar order is read as names and what is listed under each", () => {
  assert.deepEqual(sidebar(), {
    Studying: ["Screens", "Flows", "Parts"],
    Components: ["Feedback", "Data Display"],
  });
  assert.equal(conformance.parseSidebar("const preview = {}; export default preview;"), null);
});

test("the title and tag are the meta's, not the first ones in the file", () => {
  const meta = parseMeta(story("Studying/Parts/Surface", "part"));
  assert.equal(meta.title, "Studying/Parts/Surface");
  assert.equal(meta.tag, "part");
  const inline = parseMeta(`const fixture = { title: "A song name" };
export default { title: 'Studying/Parts/Surface', tags: ["part"] } satisfies Meta;`);
  assert.equal(inline.title, "Studying/Parts/Surface");
});

test("a story file whose meta has no readable title is a violation, not skipped", () => {
  const findings = scanSources({ "a.stories.tsx": story(null, "part") }, sidebar());
  assert.equal(findings.length, 1);
  assert.match(findings[0], /title/);
});

test("a title whose tier disagrees with the tag is a violation", () => {
  const findings = scanSources(
    { "a.stories.tsx": story("Studying/Screens/Route", "flow", play) },
    sidebar(),
  );
  assert.equal(findings.length, 1);
  assert.match(findings[0], /"Screens".*"flow"/);
});

test("a title must read Feature/Tier/Name", () => {
  const findings = scanSources({ "a.stories.tsx": story("Studying/Route", "part") }, sidebar());
  assert.equal(findings.length, 1);
  assert.match(findings[0], /Feature\/Tier\/Name/);
});

test("a feature or a tier missing from the sidebar order is a violation", () => {
  const findings = scanSources(
    {
      "feature.stories.tsx": story("Telegram/Flows/Guest trial", "flow", play),
      "tier.stories.tsx": story("Studying/Widgets/Meter", "part"),
      "group.stories.tsx": story("Components/Gadgets/Meter", "part"),
    },
    sidebar(),
  );
  assert.equal(findings.length, 3);
  assert.match(findings[0], /"Telegram".*sidebar order/);
  assert.match(findings[1], /"Widgets".*"Studying"/);
  assert.match(findings[2], /"Gadgets".*"Components"/);
});

test("a shared design-system title is a part in a listed group", () => {
  assert.deepEqual(
    scanSources({ "ok.stories.tsx": story("Components/Feedback/ErrorState", "part") }, sidebar()),
    [],
  );
  const findings = scanSources(
    { "page.stories.tsx": story("Components/Feedback/ErrorState", "screen") },
    sidebar(),
  );
  assert.equal(findings.length, 1);
  assert.match(findings[0], /must be tagged part/);
});

test("conforming titles in the sidebar order pass clean", () => {
  assert.deepEqual(
    scanSources(
      {
        "screen.stories.tsx": story("Studying/Screens/Route", "screen"),
        "flow.stories.tsx": story("Studying/Flows/Lesson", "flow", play),
        "deep.stories.tsx": story("Studying/Parts/Surface/Say it back", "part"),
      },
      sidebar(),
    ),
    [],
  );
});

test("an unreadable sidebar order fails the check instead of switching the title rules off", () => {
  const files = { "a.stories.tsx": story("Studying/Parts/Surface", "part") };
  const findings = conformance.check(files, "const preview = {}; export default preview;");
  assert.equal(findings.length, 1);
  assert.match(findings[0], /storySort/);
  assert.deepEqual(
    conformance.check(files, `export default { parameters: { options: { storySort: { order: ["Studying", ["Parts"]] } } } };`),
    [],
  );
});

// A routed page tagged flow used to have the page-level rules switched off by
// the preview, because only screens owned the document. Every flow in the
// catalog renders a route-level view or a journey through one and passes
// those rules, so a flow owns the page too and may not disable them.
test("a flow disabling any page-level rule is a violation", () => {
  for (const rule of ["landmark-one-main", "page-has-heading-one", "region"]) {
    const findings = scanSources({
      "a.stories.tsx": `title: "X/Flows/Y", tags: ["flow"], rules: [{ id: "${rule}", enabled: false }]
export const Ready = { play: async () => {} }`,
    });
    assert.equal(findings.length, 1, rule);
    assert.match(findings[0], /fragment/);
  }
});

test("only the parts tier may disable page-level rules", () => {
  assert.deepEqual(
    scanSources({
      "part.stories.tsx": 'title: "X/Parts/Y", tags: ["part"], rules: [{ id: "region", enabled: false }]',
    }),
    [],
  );
});

// The walk skipped every path containing `reference/`. No vendored story under
// `src` uses that suffix (the vendored catalog sits in test/ as `.reference`
// files), but app-owned code copied from the reference client lives in
// `src/shell/reference/`, so its stories went unchecked.
test("a story under a reference directory in src is checked like any other", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(tmpdir(), "story-conformance-"));
  try {
    await mkdir(path.join(root, "src/shell/reference"), { recursive: true });
    await writeFile(
      path.join(root, "src/shell/reference/page.stories.tsx"),
      'export default { title: "Shell/Screens/Page", tags: ["flow"] };\n',
    );
    await writeFile(
      path.join(root, "preview.tsx"),
      'export default { parameters: { options: { storySort: { order: ["Shell", ["Screens", "Flows", "Parts"]] } } } };\n',
    );
    const errors = [];
    const original = console.error;
    console.error = (...line) => errors.push(line.join(" "));
    let code;
    try {
      code = conformance.main(["--root", path.join(root, "src"), "--preview", path.join(root, "preview.tsx")]);
    } finally {
      console.error = original;
    }
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /shell\/reference\/page\.stories\.tsx/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Review of #120: the pinned accessibility addon (10.6.8) skips a story
// entirely when `parameters.a11y.disable` is true, when `parameters.a11y.test`
// is "off", or when the story's `globals.a11y.manual` is true. The page-rule
// check above never saw these, so a screen or flow could switch every axe rule
// off and pass. A value the check cannot read as a literal counts as an
// opt-out, because it cannot be ruled out.
const optOuts = {
  "meta disable": (tag) => `const meta = { title: "Studying/${tag === "flow" ? "Flows" : "Screens"}/Route", tags: ["${tag}"], parameters: { a11y: { disable: true } } } satisfies Meta;
export default meta;
${play}`,
  "story test off": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
export const Quiet = { parameters: { a11y: { test: "off" } } };`),
  "story manual": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
export const Manual = { globals: { a11y: { manual: true } } };`),
  // From the second review pass of #120: two spellings of the same opt-out.
  "shorthand a11y": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
const a11y = { disable: true };
export const Quiet = { parameters: { a11y } };`),
  "computed disable key": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
export const Quiet = { parameters: { a11y: { ["disable"]: true } } };`),
  "computed a11y key": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
export const Quiet = { parameters: { ["a11y"]: { test: "off" } } };`),
  "computed key the check cannot read": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
const key = "disable";
export const Quiet = { parameters: { a11y: { [key]: true } } };`),
  "unreadable disable": (tag) =>
    story(`Studying/${tag === "flow" ? "Flows" : "Screens"}/Route`, tag, `${play}
const quiet = true;
export const Quiet = { parameters: { a11y: { disable: quiet } } };`),
};
test("a screen or flow that switches the accessibility addon off is a violation", () => {
  for (const tag of ["screen", "flow"]) {
    for (const [name, source] of Object.entries(optOuts)) {
      const findings = scanSources({ "a.stories.tsx": source(tag) }, sidebar());
      assert.equal(findings.length, 1, `${tag}: ${name}`);
      assert.match(findings[0], /accessibility addon/, `${tag}: ${name}`);
    }
  }
});
test("a part may switch the addon off, and test levels other than off are not opt-outs", () => {
  assert.deepEqual(
    scanSources(
      {
        "part.stories.tsx": story("Studying/Parts/Surface", "part", 'export const Quiet = { parameters: { a11y: { disable: true } } };'),
        "flow.stories.tsx": story("Studying/Flows/Lesson", "flow", `${play}
export const Strict = { parameters: { a11y: { test: "error" } } };
export const Todo = { parameters: { a11y: { test: "todo", disable: false } }, globals: { a11y: { manual: false } } };
export const Computed = { parameters: { a11y: { ["test"]: "error" } } };`),
        "shorthand-part.stories.tsx": story("Studying/Parts/Meter", "part", `const a11y = { disable: true };
export const Quiet = { parameters: { a11y } };`),
      },
      sidebar(),
    ),
    [],
  );
});
