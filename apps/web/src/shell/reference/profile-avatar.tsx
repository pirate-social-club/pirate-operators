import { cn } from "../../design-system.ts";
export { handleInitial, safeAccountHandle } from "./account-handle.ts";

/** Single-person profile icon matching Paper `Parts/Shell/AppSidebar` and `Screens/Songs/YourSongs`. */
export function IconPerson(props: { class?: string; filled?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      class={cn("size-5 shrink-0", props.class)}
      fill="currentColor"
      viewBox="0 0 256 256"
    >
      <path
        d={
          props.filled
            ? "M230.93,220a8,8,0,0,1-6.93,4H32a8,8,0,0,1-6.92-12c15.23-26.33,38.7-45.21,66.09-54.16a72,72,0,1,1,73.66,0c27.39,8.95,50.86,27.83,66.09,54.16A8,8,0,0,1,230.93,220Z"
            : "M230.92,212c-15.23-26.33-38.7-45.21-66.09-54.16a72,72,0,1,0-73.66,0C63.78,166.78,40.31,185.66,25.08,212a8,8,0,1,0,13.85,8c18.84-32.56,52.14-52,89.07-52s70.23,19.44,89.07,52a8,8,0,1,0,13.85-8ZM72,96a56,56,0,1,1,56,56A56,56,0,0,1,72,96Z"
        }
      />
    </svg>
  );
}
