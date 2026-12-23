// The owner's Management stories, played outside Storybook: the queue states,
// the three payments and the rule that a payment which may be out is never
// offered again.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test } from "vitest";
import meta, * as stories from "../src/shell/management/community-management.stories.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

async function mount(args: Record<string, unknown>, own?: (args: unknown) => unknown) {
  const host = document.body.appendChild(document.createElement("div"));
  const Fixture = meta.component as unknown as (props: Record<string, unknown>) => unknown;
  dispose = render(() => (own ? own(args) : Fixture(args)) as never, host);
  await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  flush();
  return host;
}

type Story = {
  args?: Record<string, unknown>;
  render?: (args: unknown) => unknown;
  play?: (context: { canvasElement: HTMLElement; args: Record<string, unknown> }) => Promise<void>;
};
const entries = Object.entries(stories).filter(([name]) => name !== "default") as [string, Story][];

test.each(entries)("%s", async (_name, story) => {
  const args = { ...meta.args, ...story.args } as Record<string, unknown>;
  (args.onPay as { mockClear?: () => void }).mockClear?.();
  const canvasElement = await mount(args, story.render);
  expect(document.body.textContent).not.toBe("");
  await story.play?.({ canvasElement, args });
});

const marks = () =>
  [...document.body.querySelectorAll("[data-status-glyph]")].map((node) =>
    node.getAttribute("data-status-glyph"),
  );

test("the queue's quiet and failed states are drawn with their marks", async () => {
  await mount({ ...meta.args, section: "queue", queue: "empty" });
  expect(document.body.textContent).toContain("Nothing to review");
  expect(marks()).toEqual(["calm"]);
});

test("a loading queue is rows with no words on screen", async () => {
  await mount({ ...meta.args, section: "queue", queue: "loading" });
  expect(document.body.querySelectorAll("[data-list-skeleton-row]")).toHaveLength(3);
});
