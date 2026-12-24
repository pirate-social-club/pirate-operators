"""The two steps of `community-upgrade` that load a release's image and record it,
against the real Docker. Used by test/web2-upgrade-real-docker.test.ts. The rest of
the release is not there, so its node and its folder are stand-ins, and one account
does what root and the service account do on a server."""
import json
from pathlib import Path
import sys

LINUX = Path(__file__).resolve().parents[2] / "deploy/linux"
sys.path.insert(0, str(LINUX / "web2-upgrade-host"))
from host import Host  # noqa: E402
from prepare import Copy  # noqa: E402

given = json.load(sys.stdin)
work = Path(given["work"])
h = Host("site", given["tarSha256"])
h.state = h.work = work
h.facts = {"resourceDirectory": given["resourceDirectory"]}
h.done = {"release": {"files": {"image.tar": {"sha256": given["tarSha256"]}}},
          "verify": {"imageId": given["imageId"], "derivedManifest": given["derivedManifest"]}}
h.release_tool = lambda script, *args: h.run([given["node"], LINUX / script, *args])
copy = Copy(h, work / "inbox")
h.done["image"] = copy.image()
print(json.dumps({"image": h.done["image"], "bind": copy.bind()}))
