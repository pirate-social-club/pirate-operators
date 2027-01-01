"""Start and stop the one attended session, without a terminal.

The service belongs to systemd, so a lost SSH connection cannot send it SIGHUP.
Its standard output is a new private file, the only place where the pairing code
appears. A service that renews an unused code appends the new one to that file.
The unit has its own control group, which also holds Caddy. If the main process
ends for any reason, systemd ends the rest, so no public listener outlives it.
"""
import json
import os
from pathlib import Path
import re
import tempfile
import time

from web2_host_setup_base import Stop, require
from web2_host_setup_units import UnitSteps

ATTENDED = "pirate-web2-attended.service"
START_SECONDS, STOP_SECONDS = 300, 300
SOCKETS = ("pin", "speech", "telegram", "dance-renderer")
# A release never unlinks these two. After a clean stop a dead one stays, and
# refuses connections until the next listener takes its place.
STAYING = ("telegram", "dance-renderer")
# Exit 0 only for a path that is absent or a socket that refuses a connection.
# A connection to a file that is no socket is refused too, so check the type
# first. Any other result is an uncaught exception or a connection: exit 1.
PROBE = """
import os, socket, stat, sys
folder, name = os.path.split(sys.argv[1])
try:
    os.chdir(folder)
    if not stat.S_ISSOCK(os.lstat(name).st_mode): sys.exit(1)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(2)
        s.connect(name)
except (FileNotFoundError, ConnectionRefusedError):
    sys.exit(0)
sys.exit(1)
"""
# The first code has no expiry. A renewed one has. The last whole line is current.
CODE = re.compile(rb"Private pairing code(?: \(expires [0-9TZ:.-]+\))?: [A-Za-z0-9_-]{43}\n\Z")


class AttendedSteps(UnitSteps):
    def attended(self):
        """`inactive`, `failed`, or `live` while any process can remain."""
        text = self.h.root(["/usr/bin/systemctl", "show", "--property=ActiveState", ATTENDED])[1]
        state = text.strip().removeprefix("ActiveState=")
        require(state in ("inactive", "failed", "active", "activating", "deactivating", "reloading"), "attended_state_unknown")
        return state if state in ("inactive", "failed") else "live"

    def leftovers(self):
        """What a controller that stopped cleanly removes, and any socket that
        may still have a listener. Never removed here."""
        paths = [self.state / "control/active-web2-service.json",
                 *(self.state / f"inputs/community-{name}.sock" for name in SOCKETS)]
        staying = [self.state / f"inputs/community-{name}.sock" for name in STAYING]
        ports = (80, 443, self.c["ports"]["front"], self.c["ports"]["inner"])
        left = [path.name for path in paths if os.path.lexists(path) and not (path in staying and self.refuses(path))]
        return left + [f"port-{port}" for port in ports if not self.h.port_free(port)]

    def refuses(self, path):
        """The service account can change this folder, so root never connects to
        a path in it. The account does, with no more access than it has."""
        return self.h.run(["/usr/bin/python3", "-I", "-B", "-c", PROBE, str(path)], user=True, allow=(0, 1), seconds=30)[0] == 0

    def released(self):
        # A failed unit, a lock or a socket means an unclean exit. Its evidence
        # stays for the operator, and nothing else may start before that.
        left = self.leftovers()
        require(not left, "attended_not_released", found=left)

    def session_file(self):
        """A new file that belongs to the service account, in a folder that only
        root can enter. systemd opens the file, so the account needs no path to
        it and cannot replace or link it."""
        folder = self.directory(self.root / "attended", private=False, mode=0o700)
        for old in folder.iterdir():
            old.unlink()  # No session runs, so any code in it is dead.
        fd, name = tempfile.mkstemp(dir=folder, prefix="session-")
        try:
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
        self.h.own(name)
        return name

    def write(self, path, data, mode=0o600, owned=False):
        super().write(path, data, mode, owned)
        # Supervisor publishes this once under both locks. Bind the read-only
        # view before starting the manager, whose reply can be lost.
        if "shared" in self.c and self.installer and path == self.h.setup / "watcher.json":
            from web2_host_setup_site import publish_status
            publish_status(self, ready=False, registering=True)

    def private_status(self, ready=False):
        if "shared" in self.c and self.installer and os.path.lexists(self.h.setup / "watcher.json"):
            from web2_host_setup_site import publish_status
            publish_status(self, ready)

    def attend(self):
        self.private_status()
        require(not self.active(self.units["web"]), "controller_already_running")
        state = self.attended()
        if state != "live":
            # The registrar pays for enrollment. Only the bound private setup
            # may enter the Wizard short. Permanent startup rechecks balances.
            funding = self.registration_balances() if "shared" in self.c and self.installer else self.funded()
            self.released()
            if state == "failed":
                self.h.root(["/usr/bin/systemctl", "reset-failed", ATTENDED])
            if not self.active(self.units["agent"]):
                self.h.root(["/usr/bin/systemctl", "start", self.units["agent"]])
                require(self.active(self.units["agent"]), "key_agent_not_running")
            # Recorded first, so a run that is cut off here still knows the file.
            output = self.save("attended", {"output": self.session_file()})["output"]
            print(json.dumps({"status": "attended_wizard_starting", "credential": self.done["credential"], "funding": funding,
                              "output": output}), flush=True)
            self.h.root(self.attended_command(output))
        require("attended" in self.done, "attended_not_started_by_setup")
        self.await_code(Path(self.done["attended"]["output"]))

    def attended_command(self, output):
        prefix, linux = self.h.tools(self.release)
        low = ["--property=AmbientCapabilities=CAP_NET_BIND_SERVICE", "--property=CapabilityBoundingSet=CAP_NET_BIND_SERVICE"]
        return ["/usr/bin/systemd-run", "--service-type=exec", "--unit=" + ATTENDED, "--uid=" + self.c["serviceUser"],
                f"--property=SupplementaryGroups={self.done['engine']['gid']}", "--property=UMask=0077", "--property=LimitCORE=0",
                "--property=LimitNOFILE=65536", "--property=KillMode=control-group", "--property=SendSIGKILL=yes", "--property=TimeoutStopSec=90",
                "--property=StandardInput=null", "--property=StandardOutput=file:" + output, "--property=StandardError=journal",
                *(low if self.h.low_ports_restricted() else []), f"--setenv=HOME={self.state}", "--setenv=PATH=/usr/bin:/bin",
                "--setenv=PIRATE_WEB2_ATTENDED=1",  # systemd does not restart this unit, so a slow start retries inside.
                *prefix, str(linux / "web2-service-boot.ts"), self.done["provisioned"]["installation"]]

    def session_text(self, output):
        try:
            return output.read_bytes()
        except FileNotFoundError:
            raise Stop("attended_output_missing", unit=ATTENDED)

    def await_code(self, output):
        """Report where the code is. Never print it."""
        shown = {"unit": ATTENDED, "output": str(output)}
        deadline = time.monotonic() + START_SECONDS
        while not CODE.search(self.session_text(output)):
            require(self.attended() == "live", "attended_service_stopped", unit=ATTENDED)
            if time.monotonic() >= deadline:
                raise Stop("attended_wizard_starting", 3, **shown)
            time.sleep(0.5)
        # The file outlives the service, so check that the code can still work.
        require(self.attended() == "live", "attended_service_stopped", unit=ATTENDED)
        self.private_status(ready=True)
        print(json.dumps({"status": "attended_wizard_ready", **shown}), flush=True)

    def stop_attended(self):
        """One SIGTERM to the main process, then proof that control is free."""
        require("units" in self.done, "attended_not_started_by_setup")
        require(not self.active(self.units["web"]), "controller_already_running")
        if self.attended() == "live":
            # `systemctl stop` would signal every process at once and later kill.
            self.h.root(["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", ATTENDED])
            deadline = time.monotonic() + STOP_SECONDS
            while self.attended() == "live":
                if time.monotonic() >= deadline:
                    raise Stop("attended_still_stopping", 3, unit=ATTENDED)
                time.sleep(0.5)
        require(self.attended() == "inactive", "attended_stop_failed", unit=ATTENDED)
        self.released()
        if "attended" in self.done:
            Path(self.done["attended"]["output"]).unlink(missing_ok=True)
        self.private_status()
        print(json.dumps({"status": "attended_released", "permanentUnit": self.units["web"]}), flush=True)
