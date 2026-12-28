"""Run the shipped setup program as root, up to the step that measures the container.

The release, Docker and the terminal are stand-ins. Folders, owners, modes and the
account of every command are real. usage: web2-return-server.py CHOICES [OLD_ADDRESS | --permit]
"""
import importlib.util
import json
import os
from pathlib import Path
import sys

os.umask(0o022)  # As for root on Ubuntu.
APP = Path("/mnt")  # The checkout, where the service account can read it.
spec = importlib.util.spec_from_file_location("setup", APP / "deploy/linux/web2-host-setup-cli.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
ID = sys.modules["web2_host_setup_base"].ID
typed = sys.argv[2] if len(sys.argv) > 2 else None


class Machine(setup.Host):
    library, tmpfiles, runtime = Path("/var/lib/library"), Path("/var/lib/tmpfiles"), Path("/var/lib/run")

    def account(self, name, home):
        self.home = str(home)  # The test host keeps its accounts. Only the number counts.

    def tools(self, release):
        return ["/var/lib/node", "--import", str(APP / "apps/community-wizard/node_modules/tsx/dist/loader.mjs")], APP / "deploy/linux"

    def interactive(self):
        return True

    def ask(self, prompt):
        return typed


class Server(setup.Setup):
    def space(self):
        pass

    def writers(self):
        pass

    def shipment(self):
        return True

    engine = caddy = image = shipment

    def verify(self):
        return {"release": "/var/lib/release/" + self.id, "plans": f"/var/lib/pirate-web2/{self.id}/plans"}

    def tools(self):
        return "/var/lib"

    def folders(self):
        self.c = {**self.c, "serviceUser": str(ID)}  # systemd-tmpfiles needs an account that exists, or a number.
        return super().folders()

    def measure(self):
        raise setup.Stop("reached_measure", 3)


for path in (Machine.tmpfiles, Machine.runtime):
    path.mkdir(exist_ok=True)
choices = sys.argv[1]
if typed != "--permit":
    setup.Setup = Server
    sys.exit(setup.main([choices, *([typed] if typed == "--without-comments" else [])], Machine()))
server = Server(Machine(), setup.load_choices(choices))
server.recorded()
server.h.home = str(server.state)
server.host = server.root / "public/host-new"
try:
    print(json.dumps(server.permit_return()))
except setup.Stop as stop:
    print(json.dumps(stop.report), file=sys.stderr)
    sys.exit(1)
