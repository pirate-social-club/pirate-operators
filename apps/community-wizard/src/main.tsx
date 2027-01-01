import "../../web/src/abort-signal-any.ts";
import { WizardEntry } from "./wizard-entry.tsx";
import { render } from "@solidjs/web";
import "./setup/setup.css";
import "./legacy.css";

render(() => <WizardEntry />, document.getElementById("root")!);
