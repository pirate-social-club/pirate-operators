import { accessSync, constants, readdirSync } from "node:fs";
import { join } from "node:path";

// Use the pinned version when present. Ignore incomplete SDK installs and previews.
export function buildTools(sdk) {
    const base = join(sdk, "build-tools");
    let versions = [];
    try { versions = readdirSync(base); } catch { /* Report the missing package below. */ }
    const stable = versions.filter(v => /^\d+\.\d+\.\d+$/.test(v) && parseInt(v,10) >= 35);
    const version = ["35.0.0", ...stable.sort((a,b) => b.localeCompare(a,"en",{numeric:true}))].find(v => {
        try {
            for (const file of ["aapt", "aapt2", "apksigner", "zipalign", "dexdump"]) {
                accessSync(join(base,v,file), constants.X_OK);
            }
            return true;
        } catch { return false; }
    });
    if (!version) throw new Error('Install Android SDK Build Tools with sdkmanager "build-tools;35.0.0"');
    return join(base, version);
}
