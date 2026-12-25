import type { StudyPublicationReceipt } from "../../../../packages/study/publication-view.ts";

export interface LearningPublicationView {
  state: "unbound" | "bound" | StudyPublicationReceipt["state"];
  receipt: StudyPublicationReceipt | null;
}
