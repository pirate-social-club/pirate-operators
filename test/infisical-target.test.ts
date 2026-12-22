// Ways a site or environment input could go wrong, written before the checks:
// 1. It carries credentials, a path, a query or a fragment into a login request.
// 2. It is not HTTPS, so a login or key would cross the network in the clear.
// 3. Two spellings of one site pass, so a reviewed value and a used one differ.
// 4. An empty or null value silently selects the default site.
// 5. An environment name changes the request, or hides a line break.
import assert from "node:assert/strict";
import test from "node:test";
import { infisicalTarget } from "../packages/community/infisical-target.ts";

test("only a plain HTTPS origin and a plain environment slug select a secret store", () => {
  assert.deepEqual(infisicalTarget(), { siteUrl: "https://app.infisical.com", environment: "staging" });
  for (const site of ["https://eu.infisical.com", "https://secrets.example.org:8443"])
    assert.deepEqual(infisicalTarget(site, "production"), { siteUrl: site, environment: "production" });
  for (const site of ["", null, 1, "app.infisical.com", "http://app.infisical.com", "file:///etc/passwd", "javascript:alert(1)",
    "https://user@app.infisical.com", "https://user:pass@app.infisical.com", "https://app.infisical.com/", "https://app.infisical.com/api",
    "https://app.infisical.com?x=1", "https://app.infisical.com?", "https://app.infisical.com#x", "https://app.infisical.com#",
    "https://app.infisical.com:443", "https://APP.infisical.com", " https://app.infisical.com", "https://app.infisical.com\n",
    "https://app.infisical.com\\@other.example", "https://", "https://" + "a".repeat(2048) + ".example"])
    assert.throws(() => infisicalTarget(site), { code: "infisical_url_invalid" }, String(site));
  for (const name of ["", null, 1, "Staging", "prod env", "prod/other", "../prod", "prod\n", "-prod", "prod-", "prod_1", "prod&x=1", "a".repeat(65)])
    assert.throws(() => infisicalTarget(undefined, name), { code: "infisical_environment_invalid" }, String(name));
});
