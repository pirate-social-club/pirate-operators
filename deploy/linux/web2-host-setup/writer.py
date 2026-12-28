"""Join the Swarm writer on this server with the site. Its own installer made it."""
import json
import os

from web2_host_setup_base import Stop, require
from web2_host_setup_record import Record

# What only a services file for a writer somewhere else names.
ELSEWHERE = {"swarmNodeUrl", "swarmGatewayUrl", "paidOwner", "postageBatchId"}
# All that the writer tells about two rights which it only reserved.
PAIR = {"site", "serviceIP", "writerHost", "gatewayHost", "paidOwner", "serviceHash", "playbackHash", "probeReference", "probeSha256"}


class WriterSteps(Record):
    def writer_here(self, services):
        """Whether the services file leaves the writer to this server."""
        if "live" not in self.c["features"]:
            return False
        try:
            live = json.loads(services).get("live")
        except (ValueError, AttributeError):
            return False  # The composition names what is wrong with the file.
        return type(live) is dict and not ELSEWHERE & live.keys()

    def writer_command(self, *args):
        program = str(self.h.writer)
        require(os.path.lexists(program), "live_writer_missing",
                next="Live needs a Swarm writer. Install it on this server first, then run setup again.")
        info = os.lstat(program)
        require(os.path.isfile(program) and not os.path.islink(program) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                "live_writer_unsafe", path=program)
        status, text = self.h.root(["/usr/bin/python3", "-I", "-B", program, *args], allow=(0, 3))
        try:
            row = json.loads(text.splitlines()[-1])
        except (IndexError, ValueError):
            raise Stop("live_writer_unreadable")
        return status, row

    def writer_ready(self):
        """The writer's public values, or a stop until it can sell a Live for this site."""
        status, seen = self.writer_command("--status")
        require(status == 0 and seen.get("status") == "ready", "live_writer_not_ready", writer=seen.get("status"),
                next=f"{seen.get('say', '')} Paid Live can only be chosen now, so setup waits for it. "
                     "Run setup again when the writer is ready.".strip())
        require(seen["site"] == self.c["hostname"], "live_writer_for_another_site", site=seen["site"])
        return seen["public"]

    def reserve(self, hostname, ipv4):
        """The public pair of two rights that were delivered to this server. The writer reads
        them and keeps the pair. Setup sees neither right, and no site is admitted yet."""
        try:
            status, pair = self.writer_command("--reserve-playback", hostname, ipv4, str(self.state))
        except Stop as stop:
            said = {"reason": str(stop), **stop.report}
            raise Stop("hns_primary_live_refused", **{k: said[k] for k in ("reason", "next") if k in said}) from None
        require(status == 0 and type(pair) is dict and pair.keys() == PAIR and (pair["site"], pair["serviceIP"]) == (hostname, ipv4)
                and pair["serviceHash"] != pair["playbackHash"], "live_writer_refused")
        return pair

    def writer(self, services):
        """The writer's public values for the policy, once it can sell a Live.
        After the review only the reviewed values count, also while it is away."""
        if not self.writer_here(services):
            require("writer" not in self.done or "prepare" not in self.done, "inputs_changed_after_prepare")
            return None
        if "prepare" in self.done:
            require("writer" in self.done, "inputs_changed_after_prepare")
            return self.done["writer"]
        public = self.writer_ready()
        networks = json.loads(self.docker("network", "inspect", self.done["measure"]["network"])[1])
        ranges = [row["Subnet"] for row in networks[0]["IPAM"]["Config"] if ":" not in row["Subnet"]]
        require(len(ranges) == 1, "docker_network_conflict")
        made = self.done["identities"]["identities"]
        entry = self.root / "requests" / "writer-site.json"
        self.write(entry, json.dumps({"site": self.c["hostname"], "origin": "https://" + self.c["hostname"],
                                      "serviceIP": self.c["serverIpv4"], "serviceHash": made["swarmTokenSha256"],
                                      "feedOwner": made["addresses"]["live-feed"]}, separators=(",", ":")))
        status, joined = self.writer_command("--site", str(entry))
        require(status == 0 and joined.get("public") == public, "live_writer_refused")
        return self.save("writer", {"writerHost": public["swarmNodeUrl"].removeprefix("https://"),
                                    "gatewayHost": public["swarmGatewayUrl"].removeprefix("https://"),
                                    "paidOwner": public["paidOwner"], "siteNetwork": ranges[0]})
