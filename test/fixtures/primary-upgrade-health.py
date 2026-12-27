"""The model owns the units and switch. The real host probes the approved
listener inside the private network namespace, including on a repeat."""
import io
import json
from pathlib import Path
import runpy
import socket
import sys
from unittest import mock

model = runpy.run_path(str(Path(__file__).with_name("web2-upgrade-host-model.py")))
host, cli, owner, clean = (model[key] for key in ("host", "cli", "owner", "clean"))
host.SITE_WAIT = 0
prior = json.loads(sys.argv[1])
next_site = dict(prior, generation=2, priorRoot="/new")
lookups, cleaned, steps = [], [], []
resolve = socket.getaddrinfo


def local(name, *args, **kwargs):
    lookups.append(name)
    assert name == "127.0.0.1", name
    return resolve(name, *args, **kwargs)


def machine(failure=None):
    s = model["Server"](phases=model["ROTATED"], fail_at=failure, always=True)
    s.done["facts"] = s.facts = prior
    s.done["place"] = {"root": next_site["priorRoot"]}
    original = s.helper

    def helper(action, **options):
        if action == "facts":
            return prior if s.boot == 1 else next_site
        return original(action, **options)

    s.helper = helper
    for method in ("site_up", "site_answers", "reachable"):
        setattr(s, method, getattr(host.Host, method).__get__(s))
    return s


def finish(s, flags, expected):
    out = io.StringIO()
    with (mock.patch.object(host, "Host", lambda *_: s), mock.patch.object(owner, "Approved", model["Owner"]),
          mock.patch.object(clean, "clean", lambda h: cleaned.append(h.stage())),
          mock.patch.object(cli.signal, "signal"), mock.patch.object(socket, "getaddrinfo", local),
          mock.patch("sys.stdout", out), mock.patch("sys.stderr", out)):
        code = cli.upgrade(Path("/release"), "0" * 64, flags, "site")
    assert code == expected, (code, out.getvalue())
    rows = [json.loads(line) for line in out.getvalue().splitlines() if line.startswith("{")]
    assert any(row.get("siteOk") is True for row in rows), rows
    assert any(row.get("warning") == "public_address_not_checked" for row in rows), rows
    assert "public_address_not_reached" not in out.getvalue() and not s.done.get("priorDown")


server = machine()
finish(server, set(), 0)
assert cleaned == ["done"] and server.boot == 2
steps.append("upgraded")
server.restart()
finish(server, {"--continue"}, 0)
assert cleaned == ["done", "done"]
steps.append("repeated")
old = machine("created")
finish(old, set(), 4)
assert old.boot == 1 and cleaned == ["done", "done"] and lookups
steps.append("rolled back")
old.facts = dict(prior, names=dict(prior["names"], primary=dict(prior["names"]["primary"], tlsCertSha256="f" * 64)))
assert not old.site_up()
steps.append("wrong leaf refused")
print(json.dumps(steps))
