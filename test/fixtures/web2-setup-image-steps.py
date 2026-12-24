"""Everything in the first setup that Docker answers differently on another image
store, against the real Docker: `engine`, the folders of the space check, `image`,
what the receiver makes of Docker's answer, and `measure`. Used by
test/web2-upgrade-real-docker.test.ts. Stand-ins: packages and services, the
release's own node, and one ordinary account for root and the service account. The
receiver's functions run without the rest of a shipment."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tarfile

LINUX = Path(__file__).resolve().parents[2] / "deploy/linux"


def program(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), LINUX / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


setup, receiver = program("web2-host-setup-cli"), program("web2-release-shipment-cli")
given = json.load(sys.stdin)
work = Path(given["work"])
sys.modules["web2_host_setup_compose"].ID = os.getuid()  # The account in the container.


class Machine(setup.Host):
    def __init__(self):
        self.home = str(work)

    def own(self, path):
        pass

    def identity(self):
        return {}

    def environment(self, home):
        return super().environment(str(work))

    def tools(self, release):
        return [given["node"]], LINUX

    def root(self, argv, **options):
        if argv[0] == "/usr/bin/dpkg-query":
            return 1, ""  # As if nothing here updated packages.
        if argv[0] == "/usr/bin/systemctl":
            return 0, ""
        assert argv[0] == self.docker, argv
        return super().root(argv, **options)


class Steps(setup.ReleaseSteps, setup.ComposeSteps):
    def parts(self, *_):
        pass  # Only times.


s = Steps(Machine(), {"hostname": "site.example", "ports": {"upstream": given["port"]}})
s.id, s.name, s.root, s.inbox = given["installationId"], given["name"], work, work / "inbox"
s.release, s.state = Path(given["release"]), Path(given["state"])
(work / "requests").mkdir(mode=0o700, exist_ok=True)

s.done["engine"] = s.engine()
expected = {"Id": given["imageId"], "Os": "linux", "Architecture": "amd64", **given["launch"]}
with tarfile.open(s.inbox / "image.tar") as archive:
    meta = receiver.image_metadata(archive, expected)
s.done["verify"] = {"imageId": given["imageId"], "derivedManifest": meta["derivedManifest"]["digest"]}
s.done["image"] = s.image()
view = json.loads(Path(s.done["image"]["inspect"]).read_bytes())
store = receiver.verify_inspect(view, expected, meta)
record = None
if store == "containerd-snapshotter":
    for action in ("import", "check"):
        receiver.persist_or_check_binding(action, s.state / "resources", meta["derivedManifest"]["binding"])
    record = s.node("docker-image-identity.ts", "--action", "verify-binding", "--resource-dir", s.state / "resources",
                    "--config-digest", given["imageId"], installed=True)["manifestDigest"]
print(json.dumps({"store": store, "image": s.done["image"]["id"], "record": record,
                  "folders": list(map(str, s.docker_folders())), "measure": s.measure()}))
