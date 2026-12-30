"""Resume a prepared upgrade against the running installation's own records."""
import json
from pathlib import Path
import runpy
import subprocess
import sys

model = runpy.run_path(str(Path(__file__).with_name("web2-upgrade-host-model.py")))
Host = model["host"].Host
service, site, expected, node, preload = sys.argv[1:]


class Installed(model["Server"]):
    id = site
    installed_facts = Host.installed_facts
    verify_owner = Host.verify_owner

    def release_tool(self, script, action, *, feed, seconds=None):
        return subprocess.run([node, preload, model["LINUX"] / script, action],
                              input=feed, stdout=subprocess.PIPE, check=True, timeout=seconds)

    def helper(self, action, **request):
        if action == "facts" and self.boot == 2:
            return dict(self.facts, generation=2, priorRoot="/new")
        if action in ("facts", "primary-approval"):
            return Host.helper(self, action, **request)
        return super().helper(action, **request)

    # The owner page and its chain read are outside this test.
    def operation_file(self):
        pass

    def page_tool(self, *args):
        return subprocess.CompletedProcess(args, 0, b'{"commitment":{}}')


server = Installed()
server.facts = None
server.facts = server.installed_facts(service)
server.done.update(facts=server.facts, plan=model["PLAN"], place={"root": "/new"},
                   owner={"page": "page", "pageSha256": "0" * 64,
                          "commitmentSha256": model["base"].canonical_digest({})})
code = model["command"](server, "--continue")
if expected == "unreadable":
    assert code == 1 and any(json.loads(line).get("error") == "hns_primary_approval_unreadable"
                             for line in server.said.splitlines() if line.startswith("{")), server.said
    assert server.trace == ["disarm"] and server.running == model["WHOLE"][0], server.trace
    assert server.boot == 1 and server.stage() == "ready" and not server.armed
else:
    assert code == 0 and server.boot == 2 and server.stage() == "done", server.said
