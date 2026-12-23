/** @jsxImportSource @solidjs/web */
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test } from "vitest";
import { IconPlay } from "../src/design-system.ts";

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

/** What the icon draws. */
function shape(node: () => JSX.Element): string {
  const host = document.createElement("div");
  disposers.push(render(node, host));
  flush();
  return host.querySelector("svg path")!.getAttribute("d")!;
}

test("the play icon is filled unless told otherwise", () => {
  const filled = shape(() => <IconPlay filled />);
  expect(shape(() => <IconPlay />)).toBe(filled);
  expect(shape(() => <IconPlay filled={false} />)).not.toBe(filled);
});
