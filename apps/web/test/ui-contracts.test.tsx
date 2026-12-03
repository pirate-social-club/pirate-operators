// Contract baseline for the shared controls that product screens render and
// that a component-library change would replace: Modal, Sheet, DropdownMenu and
// Switch (task record pirate-ui-design-lock-20261121, "Contract baseline
// scope"). Each is rendered through the app's own barrel, with the props the
// screens pass, and checked by role, accessible name, ARIA state and keyboard
// handlers. Keys are synthetic events, so these cover the components' own
// handlers; focus containment and return on the dialogs are checked in a real
// browser by test/ui-dialog-focus.browser.ts.
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Switch,
} from "../src/design-system.ts";

const disposers: (() => void)[] = [];
beforeEach(() => {
  // jsdom has no layout; the menu scrolls its highlighted item into view.
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  vi.restoreAllMocks();
  document.body.replaceChildren();
});
const mount = (view: () => unknown) => {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(view as never, host));
  return host;
};
const key = (target: Element, name: string) => {
  for (const type of ["keydown", "keyup"])
    target.dispatchEvent(
      new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true }),
    );
};
const dialog = () =>
  vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(found, "dialog").not.toBeNull();
    return found!;
  });
// The text of the elements an ARIA id-reference attribute points to.
const referenced = (element: Element, attribute: string) =>
  (element.getAttribute(attribute) ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent?.trim())
    .join(" ");

for (const phone of [false, true])
  test(`Modal on ${phone ? "a phone" : "a wide screen"} is a named, described dialog that Escape closes`, async () => {
    const changes: boolean[] = [];
    const [open, setOpen] = createSignal(true);
    mount(() => (
      <Modal
        forceMobile={phone}
        open={open()}
        onOpenChange={(next) => {
          changes.push(next);
          setOpen(next);
        }}
      >
        <ModalContent mobileSide="bottom">
          <ModalHeader>
            <ModalTitle>Choose your handle</ModalTitle>
            <ModalDescription>People see it on your songs.</ModalDescription>
          </ModalHeader>
          <button type="button">Save</button>
        </ModalContent>
      </Modal>
    ));
    const surface = await dialog();
    expect(referenced(surface, "aria-labelledby")).toBe("Choose your handle");
    expect(referenced(surface, "aria-describedby")).toBe(
      "People see it on your songs.",
    );
    await vi.waitFor(() =>
      expect(surface.contains(document.activeElement)).toBe(true),
    );

    key(document.activeElement!, "Escape");
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).toBeNull(),
    );
    expect(changes).toEqual([false]);
  });

test("Sheet opens from its trigger as a named dialog, and Escape closes it", async () => {
  const changes: boolean[] = [];
  const host = mount(() => (
    <Sheet onOpenChange={(next) => changes.push(next)}>
      <SheetTrigger>Receive</SheetTrigger>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>Receive</SheetTitle>
          <SheetDescription>Your address on this network.</SheetDescription>
        </SheetHeader>
        <button type="button">Copy address</button>
      </SheetContent>
    </Sheet>
  ));
  const trigger = host.querySelector("button")!;
  expect(trigger.textContent?.trim()).toBe("Receive");
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  trigger.click();
  const surface = await dialog();
  expect(referenced(surface, "aria-labelledby")).toBe("Receive");
  expect(referenced(surface, "aria-describedby")).toBe(
    "Your address on this network.",
  );
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.getAttribute("aria-controls")).toBe(surface.id);
  await vi.waitFor(() =>
    expect(surface.contains(document.activeElement)).toBe(true),
  );

  key(document.activeElement!, "Escape");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')).toBeNull(),
  );
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(changes).toEqual([true, false]);
});

test("DropdownMenu opens from the keyboard, skips a disabled item, selects with Enter and closes with Escape", async () => {
  const selected: string[] = [];
  const host = mount(() => (
    <DropdownMenu placement="bottom-end" gutter={4}>
      <DropdownMenuTrigger aria-label="More">…</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onSelect={() => selected.push("Copy link")}>
          Copy link
        </DropdownMenuItem>
        <DropdownMenuItem disabled onSelect={() => selected.push("Report")}>
          Report
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => selected.push("Leave")}>
          Leave
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ));
  const trigger = host.querySelector<HTMLElement>('[aria-label="More"]')!;
  expect(trigger.getAttribute("aria-haspopup")).toMatch(/^(true|menu)$/);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
  const items = () => [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ];
  // The current item, whether the menu moves DOM focus to it or keeps focus
  // on itself and names it with aria-activedescendant.
  const current = () => {
    const active = document.activeElement;
    const descendant = active?.getAttribute("aria-activedescendant");
    const item = descendant ? document.getElementById(descendant) : active;
    return item?.getAttribute("role") === "menuitem"
      ? item.textContent?.trim()
      : undefined;
  };

  trigger.focus();
  key(trigger, "ArrowDown");
  await vi.waitFor(() => expect(menu(), "menu").not.toBeNull());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(items().map((item) => item.textContent?.trim())).toEqual([
    "Copy link",
    "Report",
    "Leave",
  ]);
  expect(items()[1].getAttribute("aria-disabled")).toBe("true");
  // The menu's focus trap sets its initial focus after the next paint, which
  // jsdom runs late, so keys pressed before then lose focus to the menu
  // container. Let the opening settle first.
  await new Promise((settled) => setTimeout(settled, 100));
  expect(menu()!.contains(document.activeElement)).toBe(true);

  key(document.activeElement!, "ArrowDown");
  await vi.waitFor(() => expect(current()).toBe("Leave"));
  key(document.activeElement!, "Enter");
  await vi.waitFor(() => expect(menu()).toBeNull());
  expect(selected).toEqual(["Leave"]);
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

  key(trigger, "ArrowDown");
  await vi.waitFor(() => expect(menu(), "menu").not.toBeNull());
  key(document.activeElement!, "Escape");
  await vi.waitFor(() => expect(menu()).toBeNull());
  expect(selected).toEqual(["Leave"]);
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
});

test("Switch is a named switch whose state follows its checked prop and reports changes", async () => {
  const changes: boolean[] = [];
  const [checked, setChecked] = createSignal(false);
  const host = mount(() => (
    <Switch
      aria-label="Record this livestream"
      checked={checked()}
      onChange={(next) => {
        changes.push(next);
        setChecked(next);
      }}
    />
  ));
  // The switch role may sit on a native checkbox or on a button (with a
  // separate hidden input for forms), so the state read is the accessible
  // one: aria-checked, or a native checkbox's own checked state without it.
  const control = host.querySelector<HTMLElement>('[role="switch"]')!;
  expect(control, "switch").not.toBeNull();
  expect(control.getAttribute("aria-label")).toBe("Record this livestream");
  const on = () =>
    control.getAttribute("aria-checked") ??
    (control instanceof HTMLInputElement ? String(control.checked) : null);
  expect(on()).toBe("false");

  control.click();
  await vi.waitFor(() => expect(on()).toBe("true"));
  expect(changes).toEqual([true]);

  setChecked(false);
  await vi.waitFor(() => expect(on()).toBe("false"));
  expect(changes).toEqual([true]);
});
