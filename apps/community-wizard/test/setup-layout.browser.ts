import { expect, test } from "@playwright/test";
import { setupLayoutProblems } from "./setup-layout.ts";

test("review values are measured with Details expanded and the original state is preserved", async ({ page }) => {
  // Make the collapsed geometry deterministic even if the browser lays out hidden content.
  await page.setContent(`
    <style>details:not([open]) dl { display: none } details dl { padding-top: 100vh }</style>
    <main><details><summary>Details</summary>
      <dl><dt>Owner</dt><dd>Wallet address</dd></dl>
    </details></main>
  `);
  const details = page.locator("details");
  expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual([]);
  expect(await details.getAttribute("open")).toBeNull();

  await page.addStyleTag({ content: "details[open] dd { width: 2ch; white-space: nowrap; overflow: hidden }" });
  expect(await page.evaluate(setupLayoutProblems, { rail: true })).toContain('review value "Wallet address" is cut off');
  expect(await details.getAttribute("open")).toBeNull();
});

test("zero-height review values fail outside and inside open Details", async ({ page }) => {
  await page.setContent(`
    <style>dd { height: 0 }</style>
    <main>
      <dl><dt>Community</dt><dd>Harbor</dd></dl>
      <details><summary>Details</summary><dl><dt>Owner</dt><dd>Wallet</dd></dl></details>
    </main>
  `);
  const errors = ['review value "Harbor" has no size', 'review value "Wallet" has no size'];
  expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual(errors);
  await page.locator("summary").click();
  expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual(errors);
  expect(await page.locator("details").getAttribute("open")).not.toBeNull();
});
