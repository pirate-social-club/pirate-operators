// Model the frozen outage preload's inline type import under native type stripping.
// The importing module body marks the earliest it could register activation.
import { type Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";

export type StartupConfiguration = Web2LaunchConfiguration;
console.error("fixture body");
