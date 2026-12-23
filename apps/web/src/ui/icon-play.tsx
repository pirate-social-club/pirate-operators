/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";

type PlayIconProps = Omit<JSX.SvgSVGAttributes<SVGSVGElement>, "class" | "aria-hidden"> & {
  "aria-hidden"?: "true" | "false";
  class?: string;
  filled?: boolean;
};

/** The designs draw play filled and the kit's icon draws the outline unless it
 * is asked, so this asks for a caller that says nothing. design-system.ts hands
 * in the kit's icon, because only that file may import the kit. */
export function filledByDefault(Kit: (props: PlayIconProps) => JSX.Element) {
  return function IconPlay(props: PlayIconProps) {
    return <Kit {...props} filled={props.filled ?? true} />;
  };
}
