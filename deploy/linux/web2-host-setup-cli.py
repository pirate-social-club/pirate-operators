#!/usr/bin/env python3
"""Prepare one fresh Linux host for a Web2 community, up to the attended Wizard.

    sudo /usr/bin/python3 -I -B web2-host-setup-cli.py CHOICES [--require-discussion APP_ID | --without-comments | --approve DIGEST | --confirm-site DIGEST | --confirm-setup DIGEST | --names | --stop-attended]

Pin this file before running it. It pins its own parts in `web2-host-setup/`, and
runs none of them if one has changed. It needs only the Python standard library.
It runs the release's own commands and records each finished step, so the same
command continues after any stop. Shared setup authenticates the service
settings and recognition check before asking for consent. This program sends
no transaction and moves no funds. Commands are argument lists without a shell.
The service account creates secrets in private files. They never reach
arguments, output or the record.
"""
from contextlib import contextmanager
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
# A reviewed release must pin both the testnet HTTPS origin and the
# independent settings verification key here. Never read them from choices.
SHARED_SERVICE = None
# In load order. The digest of this file, which the operator compares, covers
# every part. test/web2-host-setup-attended.test.ts prints the current values.
PARTS = {
    "base": "596b472d44bac61869b29210496d9505bcdfa574b0c2bc05d8c7d35af5d5c60a",
    "download": "5fed2527823107c4bd9bfb44161cd188375f78ae392f70ecf68dc39e3288392b",
    "updates": "85ee3be9c5c8a7609c5b1c75874b515b9d51082ed22165135f9ff62ace2e5040",
    "choices": "ff21874aaff5282d72c432deb55a7f107d40e7ab3e50ed8b9dfab00cc9f26d7b",
    "record": "0dff23b91956dbc2276d317ae2cbefa991120d6618d4167dc161662f33559575",
    "room": "892f0ab71c04e0486f6f625853acbe768156811450d06617413f7edcaa7147f1",
    "space": "487ac0208864503e3280159dfeeb36e246478cb8ae8ecb42a01115d3845f427e",
    "release": "d3675df532b915b7fd83a3a1d4e521f22ab0eb3350eb4cac6c4a7ddbc9419c17",
    "names": "3c0b9cac0f85622f2928a4893267febc802196d0d1be49167c2e915cad5d6fff",
    "writer": "f06c1ac01a43b0f12dfa1d2d3992cd67c11dfe4c6611fe5e530b03197c84ea7d",
    "compose": "5c8df498f90c0ff5a5a36b11898c3d2fd6d576c55328b91742168d370f4ae90a",
    "approval": "850f982286fc0abe8c0f6512cc0c4ba1087f86611342f5273ccb0f0881306d67",
    "units": "ba55b0cc228fab9d226715afb9150b7e41224daae4fea9ee0495b2a2accab21e",
    "private": "7ce8b207a52bcf59e550c63347e6f245b00bf5a8aa9939161cf9a743ea4a9c7c",
    "attended": "83d7a86051a0b9c0de73f05baeca6db56b5f764a88ea585d0b7b6c311a8ef387",
    "local": "eb0472ba9377cf1d79e64c6e677120f603f3f6e0914be45ac1bd7acc41dd2fce",
    "machine": "5649328e5b72de1bf4782f29efecb2de9def9aebf2132ca38f00c9a7f4e2e130",
    "start": "253fbb450755395b183f1ae2f0aa1e759affbdbaf49679699a63599c02740b21",
    "supervisor": "1b197bb499c66a43f5d27ae2d62b53aa15a2278009f382a5b079eaa28851d42f",
    "readiness": "4377319dda4b2a7e84e44c24e2df6dc692da10489512d8e2bb8fc53bbc106330",
    "host": "b44bd31adeb9f4fcf97525c9eb1319952d9068f4fbb1e081ee5bcfc7ee27d5e8",
    "first_run": "f806966288e81e8be59c95600f0cb18753ee4bfcdc6f942249c122a9dd4aa89f",
    "site": "d5aa7fcf173ce68665710a6331f44333a9ae90145eabc57d3533440dc2a99b70",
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
from web2_host_setup_supervisor import Supervisor, Watcher  # noqa: E402


def private_site(*args, **options):
    """Host driver only. No argument of the unprivileged CLI selects this path."""
    from web2_host_setup_site import bind
    return bind(Setup, SHARED_SERVICE, *args, **options)


def setup_watcher(host):
    """Trusted watcher entry only. No argument of the unprivileged CLI selects this path."""
    import web2_host_setup_local as local
    import web2_host_setup_machine as machine
    import web2_host_setup_start as start
    return Watcher(host, Setup, start.advance, start.reopen, machine.snapshot, local)


class Setup(ReleaseSteps, ComposeSteps, NamesSteps, ApprovalSteps, PrivateLiveSteps, AttendedSteps):
    """The order of the steps. Each part holds the steps themselves."""
    confirmation = None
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
        if "dance" in self.c["features"] and not stop_attended:
            self.h.dance_tools()
        if "serviceUser" not in self.c:
            self.c["serviceUser"] = service_user(self.h.resident() or "pirate")
        if not stop_attended and not os.path.lexists(self.root / "steps.json"):
            self.space()  # A new setup has changed nothing yet.
        with self.site_lock():
            try:
                self.continue_setup(stop_attended)
            finally:
                self.end_session()
                self.h.updates.release()

    @contextmanager
    def site_lock(self):
        self.directory(self.root, private=False)
        with open(os.open(self.root / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Stop("setup_already_running")
            yield

    def continue_setup(self, stop_attended):
        self.recorded(adopt=not stop_attended)
        require("permanentStart" not in self.done, "pending_operation_conflict")
        if "shared" in self.c and not stop_attended:
            arm = getattr(self.h, "arm_setup_start", None)
            require(callable(arm), "host_join_unavailable")
            if getattr(arm, "__func__", None) is Supervisor.arm_setup_start:
                setup_watcher(self.h)
        if stop_attended:
            self.stop_attended()
        else:
            self.h.updates.write_rules(self.id)
            self.h.hold_updates()
            self.steps()

    def recorded(self, adopt=True):
        saved = self.root / "steps.json"
        if saved.exists():
            self.done = json.loads(saved.read_bytes())
        # These decide every path and key, so a second value needs a new host.
        fixed = {k: self.c[k] for k in ("hostname", "serverIpv4", "features", "drawingSender", "serviceUser", "ports")}
        fixed.update(shipment=self.c["shipment"]["sha256"], communityKey=self.c.get("communityKey"))
        if "shared" in self.c:
            require(self.site_approved or "choices" in self.done, "site_consent_required")
            fixed["shared"] = self.c["shared"]
            if self.installer is not None:
                fixed["installer"] = self.installer
            for key in ("ensName", "reportUrl"):
                if key in self.c:
                    fixed[key] = self.c[key]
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
            self.remove_opened()
        self.step("issuer", self.issuer)
        public = self.step("identities", self.identities)
        self.step("measure", self.measure)
        self.step("install", self.layout)
        if self.asking:
            self.ask_names()
        self.check_names()
        self.ens()  # Before the pause, so a name with a key stops here early.
        if "shared" in self.c:
            self.shared_settings(SHARED_SERVICE)
            self.step("credential", self.credential)
        elif "services" not in self.c:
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
        self.require_current_settings()
        prepared = self.step("prepare", self.prepare)
        if "playback" in self.done:
            # An interrupted private setup never starts a second attempt.
            require(self.done.get("attempts") == 1 and prepared["attempt"] == "setup-1",
                    "private_live_preparation_changed")
        reviewed = self.step("review", self.review)
        if "playback" in self.done:
            require(reviewed == prepared["commitment"] and self.approve in (None, reviewed),
                    "approved_commitment_mismatch")
        if "shared" in self.c and "signed" not in self.done:
            require(reviewed == prepared["commitment"], "setup_consent_mismatch")
            self.sync_steps()  # Persist the approval before the issuer starts.
            self.require_current_settings()
        self.step("signed", self.sign)
        if "shared" in self.c:
            import web2_host_setup_site as site_mod
            # Clear pending site-challenge state only once signing has durably committed.
            site_mod.clear_pending_request(self.h, self.c["hostname"])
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
        if "shared" in self.c:
            import web2_host_setup_local as local
            import web2_host_setup_machine as machine
            import web2_host_setup_start as start
            # Record the independently verified review binding once under the site
            # lock so stock Host.verified() reads it without trusting any draft.
            if (getattr(getattr(self.h, "arm_setup_start", None), "__func__", None) is Supervisor.arm_setup_start
                    and "installer" in self.fixed):
                self.record_review(start)
            # Register once under the site lock. The watcher takes the lock
            # separately after the attended session starts, including on retry.
            self.h.arm_setup_start(self, self.saved, start.advance, start.reopen, machine.snapshot, local)
        self.attend()

    def record_review(self, start_mod):
        drop = self.h.system / (self.units["web"] + ".d/site.conf")
        review = {
            "installer": self.fixed["installer"],
            "installationId": self.id,
            "origin": "https://" + self.c["hostname"],
            "controller": self.fixed["shared"]["controller"],
            "commitment": self.done["review"],
            "consent": self.done["consent"],
            "communityId": self.done["identities"]["identities"]["communityId"],
            "publisher": self.done["identities"]["identities"]["addresses"]["publisher"],
            "releaseSourceHead": self.saved["review"]["sourceHead"],
            "releaseArtifactDigest": self.saved["review"]["artifactDigest"],
            "dropSha256": sha256(drop),
            "funding": self.saved["review"]["funding"],
            "signedReviewSha256": start_mod.digest(self.saved),
        }
        path = self.root / "review.json"
        if os.path.lexists(path):
            saved = json.loads(path.read_bytes())
            require(saved == review, "setup_confirmation_mismatch")
        else:
            self.write(path, json.dumps(review, sort_keys=True), 0o600)
            self.sync_steps()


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
        if args[:1] in (["--private-setup"], ["--private-setup-status"]):
            from web2_host_setup_first_run import private_setup
            return private_setup(args, host)
        if args[:1] == ["--private-site"]:
            require(len(args) in (7, 8, 9), "private_site_args_invalid")
            home_arg, uid_arg, identity, directory_arg, pin_arg, service_url = args[1:7]
            require(re.fullmatch("[1-9][0-9]*", uid_arg), "private_site_args_invalid")
            tail = args[7:]
            confirm_site = confirm_setup = None
            resume = False
            if tail == ["--resume"]:
                resume = True
            elif len(tail) == 2 and tail[0] == "--confirm-site":
                confirm_site = pinned(tail[1])
            elif len(tail) == 2 and tail[0] == "--confirm-setup":
                resume = True
                confirm_setup = pinned(tail[1])
            elif tail:
                raise Stop("private_site_args_invalid")
            from web2_host_setup_site import stage_protected_shipment
            host.check()
            expected_program = Setup(host, {"hostname": "a.example"}).program()
            protected_dir = stage_protected_shipment(
                host, Path(directory_arg), int(uid_arg), pinned(pin_arg), service_url, expected_program,
            )
            setup = private_site(
                host, Path(home_arg), int(uid_arg), identity, protected_dir,
                pinned(pin_arg), service_url, confirmation=confirm_site, resume=resume,
            )
            setup.confirmation = confirm_setup
            setup.main()
            return 0
        if args[:1] == ["--setup-watcher"]:
            require(len(args) == 2, "setup_watcher_args_invalid")
            pin = pinned(args[1])
            host.check()
            watcher = setup_watcher(host)
            require(host.setup_manager.registered() == pin, "watcher_binding_changed")
            watcher.read()
            r_fd, w_fd = os.pipe()
            closed_w = [False]
            def _stop(_sig, _frame):
                if not closed_w[0]:
                    closed_w[0] = True
                    try:
                        os.close(w_fd)
                    except OSError:
                        pass
            prev = {sig: signal.signal(sig, _stop) for sig in STOPS}
            try:
                watcher.serve(r_fd, lambda state: print(json.dumps({"watcher": state}), flush=True))
            finally:
                for sig, handler in prev.items():
                    signal.signal(sig, handler)
                if not closed_w[0]:
                    closed_w[0] = True
                    try:
                        os.close(w_fd)
                    except OSError:
                        pass
                os.close(r_fd)
            return 0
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
            shared = choices and "shared" in choices
            confirming = len(args) == 3 and args[1] in ("--confirm-site", "--confirm-setup")
            require(not confirming or shared, "shared_choices_invalid")
            if shared:
                require(not (without or agreed or len(args) == 3 and not confirming), "shared_choices_invalid")
                require(stopping or SHARED_SERVICE, "shared_service_unavailable")
            elif choices and (len(args) == 1 or naming or args[1] == "--approve"):
                require_comments_choice(choices, host, args[0])
            key = take_key(choices["recognition"]["credentials"]) if choices and "recognition" in choices else None
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, held)
        approve = None
        if len(args) == 3 and (confirming or args[1] == "--approve"):
            approve = pinned(args[2])
        else:
            require(len(args) == 1 or stopping or naming or agreed or without,
                    "usage: web2-host-setup-cli.py CHOICES [--require-discussion APP_ID | --without-comments | --approve DIGEST | --confirm-site DIGEST | --confirm-setup DIGEST | --names | --stop-attended]")
        setup = Setup(host, choices, None if confirming else approve, key)
        if shared and not stopping:
            site = confirming and args[1] == "--confirm-site"
            setup.confirm_site(approve if site else None)
            setup.confirmation = approve if confirming and not site else None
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
