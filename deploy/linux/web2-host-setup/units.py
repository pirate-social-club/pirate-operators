"""Steps that install and check the permanent units."""
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import time

from web2_host_setup_base import Stop, require
from web2_host_setup_record import Record

# `community-open`, which root runs. The service account can change the installed
# release, so root takes the file only with these bytes.
OPEN = "source/deploy/linux/web2-upgrade-host/open.py"
OPEN_SHA256 = "d0e758a54b2c3078426b633ec16597d71d22e1b6d88dc4500cc283990a0c3fd4"

# How long a return waits for money, and how often it looks.
FUNDING_SECONDS, FUNDING_EVERY = 3600, 30


class UnitSteps(Record):
    def credential(self):
        return self.node("web2-host-compose-cli.ts", "--action", "credential", "--request",
                         self.request("credential", {"file": str(self.keys / "roles/service-auth.txt")}), installed=True)

    def agent(self, action):
        row = self.node("web2-host-agent-cli.ts", "--action", action, "--config", self.host / "agent.json", installed=True)
        return {k: row[k] for k in ("unitName", "emittedUnitPath", "unitSha256")}

    def install_command(self):
        """The way back to the setup page once the permanent unit runs."""
        data = (self.release / OPEN).read_bytes()
        require(hashlib.sha256(data).hexdigest() == OPEN_SHA256, "installed_command_changed", file=OPEN)
        self.write(self.h.commands / "community-open", data, 0o755)

    def install_units(self):
        self.install_command()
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
        # A reboot during shared setup cannot authorize permanent startup.
        # The web unit stays disabled; only the pinned watcher starts it after checks.
        enable = [self.units["agent"]]
        if "shared" not in self.c:
            enable.append(self.units["web"])
        self.h.root(["/usr/bin/systemctl", "enable", *enable])
        self.agent("verify-unit")
        return True

    def ready(self):
        row = self.provision("provision", *self.done["temporary_agent"])["readiness"]
        require(row["ready"] is True, "host_not_ready", reasons=row.get("pendingReasons", []))
        return True

    def active(self, unit):
        return self.h.root(["/usr/bin/systemctl", "is-active", unit], allow=(0, 3, 4))[1].strip() == "active"

    def registration_balances(self):
        """Display the reviewed accounts without granting funding or activation."""
        done = self.done
        require(done.get("signed") is True and done.get("ready") is True and done.get("units") is True
                and done.get("consent") and done["review"] == done["prepare"]["commitment"]
                and done["choices"]["installer"] == self.installer and done["choices"]["shared"] == self.c["shared"]
                and done["recognition"]["servicesSha256"] == self.saved["review"]["servicesSha256"]
                and done["recognition"]["checkedSha256"] == self.saved["files"]["provision.json"],
                "registration_not_ready")
        accounts = self.saved["review"]["funding"]
        rows = self.balances()
        require(accounts and accounts[0]["name"] == "publisher" and len(rows) == len(accounts)
                and all(row["chainId"] == 6343 and all(row[key] == value for key, value in account.items())
                        for row, account in zip(rows, accounts)), "balance_unconfirmed")
        return rows

    def funded(self):
        # Read again on every run. The operator sends any funds elsewhere.
        rows = self.balances()
        if "returning" in self.c:
            return self.await_funds(rows)
        if self.short(rows):
            raise Stop("awaiting_funding", 3, accounts=rows)
        return rows

    def balances(self):
        return self.node("web2-host-compose-cli.ts", "--action", "funding", "--request", self.host / "funding.json", installed=True)

    def short(self, rows):
        return next((row for row in rows if row["name"] == "publisher" and not row["funded"]), None)

    def await_funds(self, rows):
        """The account of a site that comes back has paid for posts. Say what is missing and go on when it is there."""
        said, deadline = None, time.monotonic() + FUNDING_SECONDS
        while row := self.short(rows):
            missing = int(row["minimumWei"]) - int(row["balanceWei"])
            shown = {"address": row["address"], "chainId": row["chainId"], "missingWei": str(missing)}
            send = f"Send at least {Decimal(missing).scaleb(-18).normalize():f} test ETH on chain {row['chainId']} to {row['address']}. It pays for the community's posts. "
            if time.monotonic() >= deadline:
                raise Stop("awaiting_funding", 3, **shown, next=send + "Then run the same command again.")
            if said != missing:
                print(json.dumps({"status": "awaiting_funding", **shown, "next": send + "Setup goes on by itself once it is there. "
                                  f"It waits for {FUNDING_SECONDS // 60} minutes. After that, run the same command again."}), flush=True)
                said = missing
            time.sleep(FUNDING_EVERY)
            try:
                rows = self.balances()
            except Stop:
                pass  # One failed read of the chain. The last balance still stands.
        return rows
