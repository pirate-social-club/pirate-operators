import { LiveBroadcastFlow } from "../media/live-broadcast.tsx";
import { browserLivePorts } from "../media/live-host-ports.ts";

export function LiveBroadcastMount(props: {
  csrf: () => string;
  onClose: () => void;
}) {
  return (
    <LiveBroadcastFlow
      onClose={props.onClose}
      ports={browserLivePorts(props.csrf)}
    />
  );
}
