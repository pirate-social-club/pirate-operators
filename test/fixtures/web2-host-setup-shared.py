"""Offline setup. Use the real launcher, composition, proof, journal and review.
Stand in for the prepared machine, host signer and system units."""
import importlib.util
import json
from pathlib import Path
import sys

program, node, machine, provider, *args = sys.argv[1:]
base = Path(machine).parent
fixture = json.loads(Path(machine).read_text())
spec = importlib.util.spec_from_file_location("setup", program)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
setup.SHARED_SERVICE = {k: fixture[k] for k in ("origin", "trust")}


def event(name):
    with (base / "events").open("a") as output:
        output.write(name + " ")


class Machine(setup.Host):
    setup = keys = library = base
    home = str(base)

    def tools(self, release):
        return [node, "--import", provider], Path(program).parent

    def identity(self):
        return {}

    def own(self, path):
        pass

    def account(self, *args):
        pass

    def port_free(self, port):
        return True

    def low_ports_restricted(self):
        return False

    def root(self, command, **kwargs):
        assert command[0] == "/usr/bin/systemd-run" and "--setenv=PIRATE_WEB2_ATTENDED=1" in command
        output, = [arg.split("file:", 1)[1] for arg in command if arg.startswith("--property=StandardOutput=file:")]
        Path(output).write_text("Private pairing code: " + "A"*43 + "\n")

    def arm_setup_start(self, setup, saved, advance, reopen, snapshot, local):
        # No supervisor in this fixture. The publisher has no funds.
        assert saved is setup.saved and local.STATUS == "--private-setup-status"
        assert all(callable(method) for method in (advance, reopen, snapshot))

    def interactive(self):
        return False


class Offline(setup.Setup):
    # The private launcher integration separately proves this binding.
    if fixture["bound"]:
        installer = dict(uid=1234, installationId="a"*32, shipmentSha256="2"*64)

    def main(self, stopping):
        self.recorded()
        self.done.update(verify={}, engine={"gid": 990}, tools=str(base), install=True, measure=True, clear=True,
                         issuer={"issuerDigest": "4" * 64, "trust": {"keyId": "host", "spki": "spki"}},
                         identities={"identities": json.loads((self.root / "public/identities.json").read_text())})
        self.steps()

    def place(self, *args):
        self.state = self.release = base

    def facts(self):
        return fixture["facts"]

    def together(self, *args):
        pass

    def space(self):
        pass

    def check(self):
        event("check")

    def preflight(self):
        event("preflight")

    def prepare(self):
        event("prepare")
        return {"host": str(self.host), "commitment": "7" * 64}

    def review(self):
        event("review")
        return super().review()

    def sign(self):
        if self.confirmation:
            raise setup.Stop("interrupted")
        event("sign")
        return True

    def step(self, name, action):
        if name == "credential":
            self.done[name] = {"ref": "service-auth", "generation": 1, "sha256": "0x" + "5" * 64}
            return self.done[name]
        if name in ("temporary_agent", "provisioned", "agent_unit", "units", "ready"):
            self.done[name] = {"installation": "/config"} if name == "provisioned" else True
            return self.done[name]
        return super().step(name, action)

    def active(self, unit):
        return unit == self.units["agent"]

    def attended(self):
        return "live" if "attended" in self.done else "inactive"

    def balances(self):
        return [dict(account, chainId=6343, balanceWei="0", funded=False)
                for account in self.saved["review"]["funding"]]


setup.Setup = Offline
sys.exit(setup.main(args, Machine()))
