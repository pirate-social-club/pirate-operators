#!/usr/bin/env python3
"""Prepare one fresh Linux host for a Web2 community, up to the attended Wizard.

    sudo /usr/bin/python3 -I -B web2-host-setup-cli.py CHOICES [--require-discussion APP_ID | --without-comments | --approve DIGEST | --names | --stop-attended]

Pin this file before running it. It pins its own parts in `web2-host-setup/`, and
runs none of them if one has changed. It needs only the Python standard library.
It runs the release's own commands and records each finished step, so the same
command continues after any stop. All work that does not need the operator's
services file happens first, while contracts are deployed and verified
elsewhere. This program sends no transaction and moves no funds. Commands are
argument lists without a shell. Secrets are created by the service account in
private files and never reach arguments, output or the record.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import signal
import stat
import subprocess
import sys
import types

SELF = "source/deploy/linux/web2-host-setup-cli.py"
FOLDER = "web2-host-setup"
# The standalone launcher has no Node runtime or release files yet. A release
# with reviewed registrar pins must bind their module here as part of setup.
PRIMARY_REGISTRAR_SHA256 = "093f32f4110221df89b29c7e3bd04e0f9b31820dceeb701046e4d003e996c2a4"
# In load order. The digest of this file, which the operator compares, covers
# every part. test/web2-host-setup-attended.test.ts prints the current values.
PARTS = {
    "base": "596b472d44bac61869b29210496d9505bcdfa574b0c2bc05d8c7d35af5d5c60a",
    "download": "5fed2527823107c4bd9bfb44161cd188375f78ae392f70ecf68dc39e3288392b",
    "updates": "85ee3be9c5c8a7609c5b1c75874b515b9d51082ed22165135f9ff62ace2e5040",
    "choices": "4ebc5f46a3945814a2d3ba0d5ed07a1c65539d978cc00d488d662e3ffc9325bb",
    "host": "03e68cf33cd274bb25f255f3450a4cb46870b0d7e0a0f43992e56ee0c1df1d56",
    "record": "36424f88829258eb60e2a2e220bc19f6a98ed5b9eeb7340b32baa69ea4735bb3",
    "room": "892f0ab71c04e0486f6f625853acbe768156811450d06617413f7edcaa7147f1",
    "space": "7fb04ef72eb9d38fed74bd5172d58dbdc115cce60b0dca787dc1bda9c1bb51b3",
    "release": "003a645138731fb69f62756c0772d9d45e0d232bce84cba76648293a0d8aae8d",
    "names": "3c0b9cac0f85622f2928a4893267febc802196d0d1be49167c2e915cad5d6fff",
    "writer": "f06c1ac01a43b0f12dfa1d2d3992cd67c11dfe4c6611fe5e530b03197c84ea7d",
    "compose": "d40ef4c0b1c7378a1c85d6c68cc9352e997bff279efc1f9642a35cd89fb85b4b",
    "approval": "df2b110076b172bf99f55f83eb09e94b98f731e13155a1fd6a8c2be4d334167b",
    "units": "f0642f10ef22ae0f4253244084c5111d1b8b8defec6eca3dc3069e39dc765e2a",
    "private": "54febc2cf5594ecf714cce47a493ba6d18a182d73c806ebd0664263c939afe8a",
    "attended": "f87b13d115adfcf9cee494820e998a9b91d278c3517d0ba3a31e1510699f7934",
}
STOPS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)


def load(folder):
    """Check every part, then run exactly the bytes that were checked."""
    code = {}
    for name, pin in PARTS.items():
        try:
            code[name] = (folder / (name + ".py")).read_bytes()
        except OSError:
            code[name] = b""
        if hashlib.sha256(code[name]).hexdigest() != pin:
            print(json.dumps({"error": "setup_part_changed", "part": name}), file=sys.stderr)
            sys.exit(1)
    for name, data in code.items():
        # Registered first, so a later part imports this one and never a file.
        module = sys.modules["web2_host_setup_" + name] = types.ModuleType("web2_host_setup_" + name)
        module.__file__ = str(folder / (name + ".py"))
        exec(compile(data, module.__file__, "exec"), module.__dict__)


load(Path(__file__).resolve().parent / FOLDER)

from web2_host_setup_approval import ApprovalSteps  # noqa: E402
from web2_host_setup_attended import AttendedSteps  # noqa: E402
from web2_host_setup_base import Stop, require, sha256  # noqa: E402
from web2_host_setup_choices import KEY_AGAIN, load_choices, pinned, service_user, take_key  # noqa: E402
from web2_host_setup_compose import ComposeSteps  # noqa: E402
from web2_host_setup_host import Host  # noqa: E402
from web2_host_setup_names import NamesSteps  # noqa: E402
from web2_host_setup_private import PrivateLiveSteps  # noqa: E402
from web2_host_setup_release import ReleaseSteps  # noqa: E402


class Setup(ReleaseSteps, ComposeSteps, NamesSteps, ApprovalSteps, PrivateLiveSteps, AttendedSteps):
    """The order of the steps. Each part holds the steps themselves."""
    asking = False  # Whether this run opens the names page.
    agreed = None  # The app ID for comments that the first run names,
    without = False  # or its word that the site has none.

    def program(self):
        folder = SELF.removesuffix("-cli.py")
        files = {SELF: sha256(__file__), **{f"{folder}/{name}.py": pin for name, pin in PARTS.items()}}
        if PRIMARY_REGISTRAR_SHA256 and self.c.get("hostnameMode") == "hns-primary":
            files["source/packages/community-setup/primary-registrar.ts"] = PRIMARY_REGISTRAR_SHA256
        return files

    def main(self, stop_attended=False):
        self.h.check()
        if "serviceUser" not in self.c:
            self.c["serviceUser"] = service_user(self.h.resident() or "pirate")
        if not stop_attended and not os.path.lexists(self.root / "steps.json"):
            self.space()  # A new setup has changed nothing yet.
        self.directory(self.root, private=False)
        lock = os.open(self.root / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Stop("setup_already_running")
        try:
            self.recorded(adopt=not stop_attended)
            if stop_attended:
                self.stop_attended()
            else:
                self.h.updates.write_rules(self.id)
                self.h.hold_updates()
                self.steps()
        finally:
            self.end_session()
            self.h.updates.release()
            os.close(lock)

    def recorded(self, adopt=True):
        saved = self.root / "steps.json"
        if saved.exists():
            self.done = json.loads(saved.read_bytes())
        # These decide every path and key, so a second value needs a new host.
        fixed = {k: self.c[k] for k in ("hostname", "serverIpv4", "features", "drawingSender", "serviceUser", "ports")}
        fixed.update(shipment=self.c["shipment"]["sha256"], communityKey=self.c.get("communityKey"))
        if "hostnameMode" in self.c:
            fixed["hostnameMode"] = self.c["hostnameMode"]
        if "hnsHostname" in self.c and "returning" not in self.c:
            fixed["hnsHostname"] = self.c["hnsHostname"]
        if "returning" in self.c:
            fixed["returning"] = self.c["returning"]["copySha256"]
        agreed = self.agreed or self.done.get("choices", {}).get("discussionAppId")
        without = self.without or "withoutComments" in self.done.get("choices", {})
        require(not (agreed or without) or "returning" not in self.c, "discussion_requirement_return_refused")
        if without:
            fixed["withoutComments"] = True
        if agreed:
            # Record the ID before a services file is named, so a mismatch cannot be settled by restating it.
            require("choices" in self.done or "services" not in self.c, "discussion_requirement_after_services")
            fixed["discussionAppId"] = agreed
        self.fixed = fixed
        require(self.done.get("choices", fixed) == fixed, "choices_changed")
        # The copy must have a say first, so this name is fixed when the copy is in place.
        require("returned" not in self.done or self.done["returned"].get("chosen") == self.c.get("hnsHostname"), "choices_changed")
        if "verify" in self.done:
            self.place(self.done["verify"], adopt)

    def place(self, verified, adopt=True):
        self.release, self.state = Path(verified["release"]), Path(verified["plans"]).parent
        self.name = "pirate-" + self.id[:80]
        self.owned(adopt)

    def discussion(self):
        """Compare the services file with the ID recorded before it. This cannot
        prove who agreed the ID, or that the provider accepts it."""
        agreed = self.fixed.get("discussionAppId")
        if "withoutComments" in self.fixed:
            if "services" in self.c:
                try:
                    chosen = json.loads(self.services())
                except ValueError:
                    chosen = None
                require(type(chosen) is dict and "songEngagement" not in chosen, "comments_not_chosen",
                        next="Nothing was prepared in this run. The first run said that this site has no comments, so the services file "
                             "must be valid and have no songEngagement. Ask the service operator for the right file.")
            print(json.dumps({"withoutComments": True}), flush=True)
        if agreed is None:
            return
        if "services" in self.c:
            try:
                chosen = json.loads(self.services())["songEngagement"]
            except (ValueError, KeyError, TypeError):
                chosen = None
            require(type(chosen) is dict and chosen.get("requested") is True
                    and chosen == {"requested": True, "veryAppId": agreed}, "discussion_requirement_unmet",
                    next="Nothing was prepared in this run. songEngagement in the services file must request discussion with the "
                         "app ID that the first run recorded. Ask the service operator which ID is right.")
        print(json.dumps({"requiredDiscussionAppId": agreed}), flush=True)

    def steps(self):
        self.discussion()  # Before any step can use the services file.
        # A Unix socket path is limited to 107 bytes. Check before keys exist.
        require(len(str(self.keys / "agent/socket/temporary")) < 104, "choices_hostname_too_long")
        if "returning" in self.c and "returned" in self.done:
            require("playback" not in self.done and "playback_intent" not in self.done
                    and not ("hostnameMode" in self.c and "live" in self.c["features"]), "private_live_return_refused")
        if self.asking:
            self.names_open()
        if "choices" in self.done:
            self.space()  # A continued setup needs only what is still to come.
        self.step("choices", lambda: self.fixed)
        self.h.account(self.c["serviceUser"], self.root)
        for name in ("requests", "public"):
            self.directory(self.root / name)
        self.together("shipment", "engine", "caddy")
        verified = self.step("verify", self.verify)
        self.place(verified)
        self.h.home = str(self.state)
        self.step("clear", self.clear)
        self.together("tools", "image", "folders")
        if "returning" in self.c:
            if "returned" in self.done:
                self.placement(self.done["returned"])
            else:
                self.step("returned", lambda: self.placement(self.returned()))
        # Return checks the release pins before placement and can still report
        # the copied identity on refusal. Recheck before cleanup on a resume.
        if "hostnameMode" in self.c:
            trust = self.node("web2-host-compose-cli.ts", "--action", "primary-trust", "--request", self.root / "steps.json")
            require(trust == {"state": "challenge-only"}, "hns_primary_trust_unavailable")
        if "returning" in self.c:
            require(not ("hostnameMode" in self.c and "live" in self.c["features"]), "private_live_return_refused")
            self.remove_opened()
        self.step("issuer", self.issuer)
        public = self.step("identities", self.identities)
        self.step("measure", self.measure)
        self.step("install", self.layout)
        if self.asking:
            self.ask_names()
        self.check_names()
        self.ens()  # Before the pause, so a name with a key stops here early.
        if "services" not in self.c:
            shown = {**public["identities"], "issuer": self.done["issuer"]}
            if "drawing" in public:
                shown["drawingWallet"] = public["drawing"]["drawingWallet"]
            if self.redirect():
                shown["hnsRecords"] = self.redirect()["records"]
            raise Stop("awaiting_services", 3, public=shown)
        self.saved = self.compose()  # Rechecked on every run.
        if "playback" in self.done and "prepare" not in self.done:
            self.private_start()
        if "returning" in self.c and "prepare" not in self.done:
            self.names_back()
        if "signed" not in self.done:
            self.recognition()
        if "playback" in self.done and "attempts" in self.done and "signed" not in self.done:
            # The count is a reservation, never evidence of preparation or review.
            verified = self.playback_attempt()
            require(self.step("prepare", lambda: verified) == verified, "private_live_preparation_changed")
        if "prepare" not in self.done:
            self.check()
            self.preflight()
        prepared = self.step("prepare", self.prepare)
        if "playback" in self.done:
            # An interrupted private setup never starts a second attempt.
            require(self.done.get("attempts") == 1 and prepared["attempt"] == "setup-1",
                    "private_live_preparation_changed")
        reviewed = self.step("review", self.review)
        if "playback" in self.done:
            require(reviewed == prepared["commitment"] and self.approve in (None, reviewed),
                    "approved_commitment_mismatch")
        self.step("signed", self.sign)
        if "returning" in self.c:
            self.step("return_permit", self.permit_return)
        self.step("temporary_agent", self.temporary_agent)
        self.step("provisioned", self.provisioned)
        if "playback" in self.done:
            self.private_live()
        self.step("credential", self.credential)
        self.step("agent_unit", lambda: self.agent("emit-unit"))
        self.step("units", self.install_units)
        self.step("ready", self.ready)
        self.end_session()  # Nothing after setup may rely on its check.
        if "playback" in self.done:
            self.private_ready()  # On every run. A program or unit can have changed since.
        self.attend()


def check_return_choice(choices):
    """A copy can require an explicit choice. Only the release can verify
    the signed policy and authorize placement after this read-only check."""
    if "returning" not in choices or "hostnameMode" in choices:
        return
    directory = choices["returning"]["directory"]
    try:
        folder = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return  # Setup already removes the opened copy after placement.
    except OSError:
        raise Stop("return_folder_unsafe")
    try:
        for name in ("state", "service", "service-secrets"):
            child = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=folder)
            os.close(folder)
            folder = child
        with os.fdopen(os.open("backend.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder), "rb") as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_size <= 16 * 1024 ** 2, "community_return_copy_incomplete")
            policy = json.loads(source.read(16 * 1024 ** 2))["bindingPolicy"]["body"]
            if policy["ingress"]["tls"]["kind"] == "hns-primary":
                raise Stop("hns_primary_choice_required", next='Set hostnameMode to "hns-primary" and repeat setup.')
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        raise Stop("community_return_copy_incomplete")
    finally:
        os.close(folder)


def require_comments_choice(choices, host, file):
    """Comments cannot be added to a site later, so the first run must say. A return has the answer of the lost site, and
    an installation begun by an older setup goes on without one. Before the provider key is taken or a folder is made."""
    if "returning" in choices or os.path.lexists(host.setup / choices["hostname"].replace(".", "-") / "steps.json"):
        return
    command = f"sudo /usr/bin/python3 -I -B web2-host-setup-cli.py {shlex.quote(str(file))}"
    raise Stop("comments_choice_required", next=f"Comments cannot be added later, so start with one of these two commands: "
               f"{command} --require-discussion APP_ID (with comments, APP_ID is the agreed app) or {command} --without-comments")


def main(args, host):
    key = setup = None
    try:
        # Hold signals until the key file is gone. Every later exit, including
        # one that nothing can catch, then finds no key on the disk.
        held = signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)
        try:
            stopping = args[1:] == ["--stop-attended"]
            naming = args[1:] == ["--names"]
            agreed = args[2] if len(args) == 3 and args[1] == "--require-discussion" else None
            require(agreed is None or re.fullmatch("[A-Za-z0-9_-]{1,128}", agreed), "discussion_app_id_invalid")
            without = args[1:] == ["--without-comments"]
            choices = load_choices(args[0]) if len(args) in (1, 3) or stopping or naming or without else None
            if choices:
                check_return_choice(choices)
            # Never take a recognition credential without its services file.
            # A primary still needs independent trust before any host step.
            if choices and choices.get("hostnameMode") == "hns-primary":
                require(PRIMARY_REGISTRAR_SHA256
                        and ("recognition" not in choices or "services" in choices),
                        "hns_primary_trust_unavailable")
            if choices and (len(args) == 1 or naming or args[1] == "--approve"):
                require_comments_choice(choices, host, args[0])
            key = take_key(choices["recognition"]["credentials"]) if choices and "recognition" in choices else None
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, held)
        approve = None
        if len(args) == 3 and args[1] == "--approve":
            approve = pinned(args[2])
        else:
            require(len(args) == 1 or stopping or naming or agreed or without,
                    "usage: web2-host-setup-cli.py CHOICES [--require-discussion APP_ID | --without-comments | --approve DIGEST | --names | --stop-attended]")
        setup = Setup(host, choices, approve, key)
        setup.asking, setup.agreed, setup.without = naming, agreed, without
        setup.main(stopping)
        return 0
    except Stop as stop:
        # The key of this run is gone. A check recorded earlier can be for another services file.
        if key is not None and not (setup and (setup.checked or "signed" in setup.done)):
            stop.report.update(KEY_AGAIN)
        print(json.dumps(stop.report), file=sys.stdout if stop.status == 3 else sys.stderr, flush=True)
        return stop.status
    except subprocess.TimeoutExpired:
        print('{"error":"command_timed_out"}', file=sys.stderr)
    except Exception as error:
        # The type is enough to report. A message can contain host details.
        print(json.dumps({"error": "setup_failed", "type": type(error).__name__}), file=sys.stderr)
    return 1


if __name__ == "__main__":
    if not (sys.flags.isolated and sys.dont_write_bytecode):
        print('{"error":"run_with_python3_-I_-B"}', file=sys.stderr)
        sys.exit(1)
    sys.exit(main(sys.argv[1:], Host()))
