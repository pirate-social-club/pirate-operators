import { omit, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

type CrownProps = Omit<JSX.SvgSVGAttributes<SVGSVGElement>, "class" | "aria-hidden"> & {
  "aria-hidden"?: "true" | "false";
  class?: string;
  filled?: boolean;
};

// The first closed contour of the vendored IconCrown, @phosphor-icons/core 2.1.1.
// Keep the kit's original path for outline callers.
export function withFilledCrown(Outline: (props: CrownProps) => JSX.Element) {
  return function IconCrown(props: CrownProps) {
    const rest = omit(props, "filled", "aria-hidden");
    return (
      <Show when={props.filled} fallback={<Outline {...props} />}>
        <svg aria-hidden={props["aria-hidden"] ?? "true"} fill="currentColor" viewBox="0 0 256 256" {...rest}>
          <path d="M248,80a28,28,0,1,0-51.12,15.77l-26.79,33L146,73.4a28,28,0,1,0-36.06,0L85.91,128.74l-26.79-33a28,28,0,1,0-26.6,12L47,194.63A16,16,0,0,0,62.78,208H193.22A16,16,0,0,0,209,194.63l14.47-86.85A28,28,0,0,0,248,80Z" />
        </svg>
      </Show>
    );
  };
}
