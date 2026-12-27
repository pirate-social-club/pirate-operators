import { createSignal } from "solid-js";

const [waiting, setWaiting] = createSignal(0);
export const waitingToUpload = () => waiting() > 0;
export function showUploadWait() {
  setWaiting(count => count + 1);
  return () => setWaiting(count => count - 1);
}
