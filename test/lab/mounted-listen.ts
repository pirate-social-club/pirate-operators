// Opt-in Linux lab journey. Providers are simulated.
import { registerMountedJourney } from "../fixtures/linux-web2-mounted-three-activity-journey.ts";
import { installWebAssets, playMountedSong } from "../fixtures/mounted-player.ts";

registerMountedJourney({
  controller: "staging",
  installWebAssets,
  onPublished: playMountedSong,
});
