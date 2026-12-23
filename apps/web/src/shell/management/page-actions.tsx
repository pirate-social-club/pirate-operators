import type { JSX } from "@solidjs/web";

/** A page's buttons: pinned to the bottom of a phone, after the content on desktop. */
export function PageActions(props: { children: JSX.Element }) {
  return (
    <div class="sticky bottom-0 -mx-5 -mb-5 mt-auto flex flex-col gap-2 border-t border-border-soft bg-background px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 md:static md:m-0 md:flex-row-reverse md:border-0 md:p-0">
      {props.children}
    </div>
  );
}
