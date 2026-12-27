"""The model owns the units and switch. The real host probes the approved
listener inside the private network namespace, including on a repeat."""
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import socket
import sys
import tempfile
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

history = runpy.run_path(str(Path(__file__).with_name("web2-upgrade-clean-model.py")))


def cleanup(folder, case):
    site = history["Site"](folder)
    running = site.row("5")
    facts = running["facts"]
    facts["origin"] = prior["origin"]
    if case != "ordinary":
        for key in ("hostnameMode", "names", "primaryCertificate", "primaryPlacement"):
            facts[key] = prior[key]
        facts["primaryAddress"] = "127.0.0.1"
    if case == "wrong leaf":
        other = Path(sys.argv[3]).read_bytes()
        facts["primaryCertificate"] = other.decode()
        facts["names"] = dict(prior["names"], primary=dict(prior["names"]["primary"],
                              tlsCertSha256=hashlib.sha256(other).hexdigest()))
    (site.state("5") / "steps.json").write_text(json.dumps(running))
    site.backup("gen5-to-gen6", "future")
    unknown = site.top / "releases/unrecorded"
    site.tree(unknown, {"keep": 12})
    early = case == "low space"
    if early:
        pending = site.row("only")
        del pending["facts"]
        (site.state("only") / "steps.json").write_text(json.dumps(pending))
    before = site.everything()
    lookups.clear()
    # Even ordinary trust in the live leaf must not rescue a wrong primary pin.
    trust = {"SSL_CERT_FILE": sys.argv[2]} if case in ("ordinary", "wrong leaf") else {}
    with (site.server("only" if early else "5", real_health=True) as h,
          mock.patch.dict(os.environ, trust), mock.patch.object(socket, "getaddrinfo", local)):
        if early:
            assert h.facts is None and "facts" not in h.done
            busy = site.top / "downloads" / site.commit("only")
            def space():
                model["base"].require(not site.whole("3"), "disk_space_insufficient")
            history["prepare"].Copy(h, busy).room(space)
            assert busy.exists() and site.whole("only")
        else:
            ok = clean.clean(h)
            assert ok == (case != "wrong leaf"), (case, lookups, site.out.getvalue())
    assert lookups and set(lookups) == {"127.0.0.1"}, (case, lookups)
    if case == "wrong leaf":
        assert site.everything() == before
        return
    assert not site.root("3").exists() and not site.backup_path("gen3-to-gen4", "4").exists()
    assert all(site.whole(name) for name in ("1", "4", "5"))
    assert (unknown / "keep").read_bytes() == b"x" * 12
    assert (site.top / "maintenance/restore-preserved/x").is_dir()
    for backup in (site.backup_path("gen4-to-gen5", "5"), site.backup_path("gen5-to-gen6", "future")):
        assert (backup / "database.sqlite").read_bytes() == b"x" * 9000
        assert (backup / "web2-pre-migration-backup.json").read_bytes() == b"x" * 10


for case in ("ordinary", "primary", "wrong leaf", "low space"):
    with tempfile.TemporaryDirectory() as folder:
        cleanup(folder, case)
    steps.append("cleanup " + case)
print(json.dumps(steps))
