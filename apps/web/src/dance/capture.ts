/** Explicit stored capture union; historical V1 bytes retain their original shape. */
import type { StoredDanceCapture } from "../../../../packages/dance/capture-v2.ts";
import type { DanceQueue, DanceReview } from "../../../../packages/dance/contracts.ts";
export type DanceCapture = StoredDanceCapture;
export type AnyDanceReview = DanceReview<DanceCapture>;
export type AnyDanceQueue = DanceQueue<DanceCapture>;
