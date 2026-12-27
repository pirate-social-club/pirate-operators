"""Use the installed argument parser, names step and service reader.
The shipment's two pages are already packed by setup in the calling fixture."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys

linux = Path("deploy/linux").resolve()
sys.path.insert(0, str(linux / "web2-upgrade-host"))
from owner import Approved

spec = importlib.util.spec_from_file_location("cli", linux / "web2-upgrade-host-cli.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
node, data, option = sys.argv[1:]
site = json.loads(data)
folder, digest, flags, _, units = cli.arguments([site["release"], "a" * 64, option])


class Fixture:
    id = site["installationId"]
    facts = {**site, "service": site["current"], "names": {"ens": True, "hns": False}}
    work = folder
    done = {"place": {"root": str(folder)}}

    def helper(self, action, **request):
        return json.loads(subprocess.check_output([node, linux / "web2-upgrade-host-facts.ts", action],
                                                  input=json.dumps(request).encode()))

    def folder(self, path):
        pass

    def get(self, path):
        return Path(path).read_bytes()

    def save(self, key, value):
        self.done[key] = value
        return value


class Command(Approved):
    def compose(self, action, **request):
        assert action == "ens" and request["ensName"] == "community-test.eth"
        assert request["ensKey"]["label"] == "rehearsal-listener" and request["ensKey"]["ipns"]
        return {"state": "ready", "content": "ipns", "admissionFile": site["file"]}


command = Command(Fixture(), folder)
print(json.dumps(command.named(command.names(next(iter(flags))))))
