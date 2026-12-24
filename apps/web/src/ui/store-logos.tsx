// The marks of the two app stores: Phosphor Icons 2 (phosphoricons.com, MIT),
// `apple-logo` and `google-play-logo`, fill, unchanged. The kit's own icons do not
// have them. They only name the store that a button opens.
import { cn } from "../design-system.ts";
import type { VerifierAppStore } from "../lib/verifier-device.ts";

const PATHS: Record<VerifierAppStore, string> = {
  apple: "M128.23,30A40,40,0,0,1,167,0h1a8,8,0,0,1,0,16h-1a24,24,0,0,0-23.24,18,8,8,0,1,1-15.5-4ZM223.3,169.59a8.07,8.07,0,0,0-2.8-3.4C203.53,154.53,200,134.64,200,120c0-17.67,13.47-33.06,21.5-40.67a8,8,0,0,0,0-11.62C208.82,55.74,187.82,48,168,48a72.23,72.23,0,0,0-40,12.13,71.56,71.56,0,0,0-90.71,9.09A74.63,74.63,0,0,0,16,123.4a127,127,0,0,0,40.14,89.73A39.8,39.8,0,0,0,83.59,224h87.68a39.84,39.84,0,0,0,29.12-12.57,125,125,0,0,0,17.82-24.6C225.23,174,224.33,172,223.3,169.59Z",
  google: "M239.82,114.18,72,18.16a16,16,0,0,0-16.12,0A15.68,15.68,0,0,0,48,31.87V224.13a15.68,15.68,0,0,0,7.92,13.67,16,16,0,0,0,16.12,0l167.78-96a15.76,15.76,0,0,0,0-27.64ZM160,139.31l18.92,18.92-88.5,50.66ZM90.4,47.1l88.53,50.67L160,116.69ZM193.31,150l-22-22,22-22,38.43,22Z",
};

export function StoreLogo(props: { store: VerifierAppStore; class?: string }) {
  return (
    <svg
      aria-hidden="true"
      data-store-logo={props.store}
      class={cn("size-5 shrink-0", props.class)}
      fill="currentColor"
      viewBox="0 0 256 256"
    >
      <path d={PATHS[props.store]} />
    </svg>
  );
}
