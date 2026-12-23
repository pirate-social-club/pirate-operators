"""Steps that install and check the permanent units."""
import hashlib
import os
from pathlib import Path

from web2_host_setup_base import Stop, require
from web2_host_setup_record import Record


class UnitSteps(Record):
    def credential(self):
        return self.node("web2-host-compose-cli.ts", "--action", "credential", "--request",
                         self.request("credential", {"file": str(self.keys / "roles/service-auth.txt")}), installed=True)

    def agent(self, action):
        row = self.node("web2-host-agent-cli.ts", "--action", action, "--config", self.host / "agent.json", installed=True)
        return {k: row[k] for k in ("unitName", "emittedUnitPath", "unitSha256")}

    def install_units(self):
        for unit, name in ((self.done["agent_unit"], self.units["agent"]), (self.done["provisioned"], self.units["web"])):
            data = Path(unit["emittedUnitPath"]).read_bytes()
            require(unit["unitName"] == name and hashlib.sha256(data).hexdigest() == unit["unitSha256"], "emitted_unit_changed")
            # Root installs a file that the service account wrote.
            users = [row for row in data.decode().splitlines() if row.startswith("User=")]
            require(users == ["User=" + self.c["serviceUser"]], "emitted_unit_user_invalid")
            target = self.h.system / name
            require(not os.path.lexists(target) or (target.is_file() and not target.is_symlink() and target.read_bytes() == data),
                    "unit_name_in_use", unit=name)
            self.write(target, data, 0o644)
        lines = ["[Service]", f"Environment=HOME={self.state}"]
        # With a Handshake name the floor is low now, but it can rise again at a
        # reboot. The site alone then needs this. The release takes it away from
        # Caddy whenever it serves both names.
        if "hnsHostname" in self.c or self.redirect() or self.h.low_ports_restricted():
            lines += ["AmbientCapabilities=CAP_NET_BIND_SERVICE", "CapabilityBoundingSet=CAP_NET_BIND_SERVICE"]
        self.write(self.directory(self.h.system / (self.units["web"] + ".d"), private=False) / "site.conf", "\n".join(lines) + "\n", 0o644)
        self.h.root(["/usr/bin/systemctl", "daemon-reload"])
        # Enable without starting. The attended session is the first start.
        self.h.root(["/usr/bin/systemctl", "enable", self.units["agent"], self.units["web"]])
        self.agent("verify-unit")
        return True

    def ready(self):
        row = self.provision("provision", *self.done["temporary_agent"])["readiness"]
        require(row["ready"] is True, "host_not_ready", reasons=row.get("pendingReasons", []))
        return True

    def active(self, unit):
        return self.h.root(["/usr/bin/systemctl", "is-active", unit], allow=(0, 3, 4))[1].strip() == "active"

    def funded(self):
        # Read again on every run. The operator sends any funds elsewhere.
        rows = self.node("web2-host-compose-cli.ts", "--action", "funding", "--request", self.host / "funding.json", installed=True)
        if any(row["name"] == "publisher" and not row["funded"] for row in rows):
            raise Stop("awaiting_funding", 3, accounts=rows)
        return rows
