import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatReleaseLanguage,
  formatReleasePolicy,
} from "../src/media/release-labels.ts";
import {
  CATALOG_RELEASE_POLICY,
  OWNER_RELEASE_POLICY,
} from "../src/media/community-contracts.ts";

describe("release-labels", () => {
  test("formatReleasePolicy maps machine policy identifiers to plain copy without internal brand words", () => {
    assert.equal(formatReleasePolicy(CATALOG_RELEASE_POLICY), "Catalog release");
    assert.equal(formatReleasePolicy(OWNER_RELEASE_POLICY), "Community release");
    assert.equal(
      formatReleasePolicy("pirate-owner-curated/2026-11-05/1"),
      "Curated release",
    );
    assert.equal(
      formatReleasePolicy("unknown-policy/2026-12-07/9"),
      "Standard release",
    );
    for (const input of [
      CATALOG_RELEASE_POLICY,
      OWNER_RELEASE_POLICY,
      "pirate-owner-curated/2026-11-05/1",
      "pirate-future/9999/1",
    ]) {
      const output = formatReleasePolicy(input);
      assert.ok(!output.toLowerCase().includes("pirate"), output);
      assert.ok(!output.includes("/"), output);
    }
  });

  test("formatReleaseLanguage maps BCP-47 tags to human-readable names", () => {
    assert.equal(formatReleaseLanguage("en"), "English");
    assert.equal(formatReleaseLanguage("es"), "Spanish");
    assert.equal(formatReleaseLanguage("ja"), "Japanese");
    assert.equal(formatReleaseLanguage("pt-BR").includes("Portuguese"), true);
    assert.equal(formatReleaseLanguage("und"), "Unspecified");
    assert.equal(formatReleaseLanguage(""), "Unspecified");
  });
});
