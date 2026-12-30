#!/usr/bin/python3 -IB
"""Upgrade the community on this server to a downloaded release.

    sudo community-upgrade RELEASE RELEASE_DIGEST [--names | --update-ens-page | --previous-ens-page] [--speech-units N]
        [--member-speech-units N] [--guest-speech-units N] [--check] [--site NAME]

RELEASE is the commit of a public release, which is then downloaded, or a folder
with its six files. RELEASE_DIGEST is the digest that the person who approved the
release gave you, never one from the page of the download. On a Web2 site,
--names lets the owner add a Handshake name or an ENS name. A Handshake primary
cannot add ENS here. --update-ens-page proposes this release's page for the name.
--previous-ens-page proposes the last page instead. Either needs approval of
the upgrade, then Publish in Settings. --speech-units raises how many speech units all members together may use
in a day, --member-speech-units how many one member may use, and
--guest-speech-units how many all Telegram guests together. --check prepares and
shows the upgrade and stops nothing.
--site is needed only if the server has more than one community.

Repeat the same command after any interruption. Exit codes: 0 done, 1 refused and
this run stopped nothing, 3 waiting for the owner, 4 the old version is back, 5 the
site may be down: read the message and repeat. Ctrl-C ends the command with one of
these too, until the switch begins. From then on the upgrade goes on.

After a finished upgrade it deletes older versions. The running one and the one before
it stay, see web2-upgrade-host/clean.py.

Any copy of this file may start. It checks the release against the digest, takes
the upgrade program from that release into a folder of root, and starts it. So
the program always belongs to the release that it installs.
"""
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import sys
import tarfile
import time

SYSTEM = Path("/etc/systemd/system")
LIBRARY, COMMAND = Path("/usr/local/lib/community-upgrade"), Path("/usr/local/sbin/community-upgrade")
OPEN = COMMAND.with_name("community-open")  # web2-upgrade-host/open.py
SOURCE = "source/deploy/linux/"
NAME = "web2-upgrade-host-cli.py"
RUN = Path("/run")  # Empty after each start of the server, and never full with the disk.
ROUNDS, PAUSE = 6, 540  # After so many failures since that start, the boot unit waits longer.
USAGE = "community-upgrade COMMIT_OR_FOLDER RELEASE_DIGEST [--names | --update-ens-page | --previous-ens-page] [--speech-units N] [--member-speech-units N] [--guest-speech-units N] [--give-up-live LIVE_ID] [--check] [--site NAME]"
SPEECH = {"--speech-units": "speechDailyUnits", "--member-speech-units": "speechMemberDailyUnits", "--guest-speech-units": "speechGuestDailyUnits"}
LIVE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
FILES = {"release-primary.tar", "image.tar", "release-build-manifest.json", "bootstrap-body.json", "web2-release-shipment-cli.py"}
UNSAFE = re.compile(r"""[\s"'`$%;&|<>\\*?\[\]{}()\x00-\x1f\x7f]""")  # The boot unit names the folder.


def refuse(code, **detail):
    print(json.dumps({"error": code, **detail}), file=sys.stderr)
    sys.exit(1)


def interrupted():
    """The end after Ctrl-C or a lost terminal. The boot unit is there from just before the stop until
    the end, so it also tells what an earlier or another run has begun."""
    for sig in (signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)  # A second one must not cut the answer.
    site = sys.argv[sys.argv.index("--site") + 1] if "--site" in sys.argv[:-1] else "*"
    begun = any(SYSTEM.glob(f"community-upgrade-{site}.service"))
    print(json.dumps({"error": "interrupted", "next": "This run changed nothing, but an earlier one began the upgrade and the site may be down. "
                      "Repeat the command to finish it." if begun else
                      "This run has stopped nothing and changed nothing on the site. Repeat the command to go on."}), file=sys.stderr, flush=True)
    return 5 if begun else 1


def stop_once(*_):
    """Ctrl-C or a lost line ends the wait or the clean-up. A second one must not cut the answer."""
    for sig in (signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)
    raise KeyboardInterrupt


def goes_on(*_):
    """Ctrl-C during the switch. Not `print`, which may be at work right now."""
    try:
        os.write(2, b'\n{"status": "upgrade_goes_on", "next": "The switch has begun, so it goes on by itself. Wait here for its result."}\n')
    except OSError:
        pass  # The terminal is gone.


def arguments(argv):
    rest, flags, site, units = [], set(), None, {}
    argv = list(argv)
    while argv:
        word = argv.pop(0)
        if word in ("--names", "--update-ens-page", "--previous-ens-page", "--check", "--continue"):
            flags.add(word)
        elif word == "--site" and argv:
            site = argv.pop(0)
        elif word == "--give-up-live" and argv and "giveUpLive" not in units and LIVE_ID.fullmatch(argv[0]):
            units["giveUpLive"] = argv.pop(0)
        elif word in SPEECH and argv and re.fullmatch("[1-9][0-9]{0,8}", argv[0]):
            units[SPEECH[word]] = int(argv.pop(0))
        else:
            rest.append(word)
    if len(flags & {"--names", "--update-ens-page", "--previous-ens-page"}) > 1:
        refuse("usage", usage=USAGE)
    if len(rest) != 2 or not re.fullmatch("[0-9a-f]{64}", rest[1]) or (site and not re.fullmatch("[a-z0-9][a-z0-9-]{0,99}", site)):
        refuse("usage", usage=USAGE)
    if re.fullmatch("[0-9a-f]{40}", rest[0]) and not os.path.isdir(rest[0]):
        return rest[0], rest[1], flags, site, units
    folder = os.path.abspath(rest[0])
    if UNSAFE.search(folder):
        refuse("release_folder_name_unsafe", next="Use a folder name without spaces or special characters.")
    return Path(folder), rest[1], flags, site, units


def make_room(site, digest, busy):
    """Old versions go before the download if there is no room for it."""
    from clean import clean, not_removed
    from host import Host
    h = Host(site or only_site(SYSTEM), digest)
    try:
        h.open(take_over=False)
        return clean(h, busy)
    except Exception as error:
        not_removed(error)
        return False
    finally:
        h.unlock()


def download(commit, digest, site):
    sys.path.insert(0, str(Path(__file__).resolve().parent / "web2-upgrade-host"))
    try:
        from download import HOME, Refused, release
    except ImportError:
        refuse("download_program_missing", next="Download the release first, as the upgrade guide says, and name its folder.")
    try:
        try:
            return release(commit, digest)
        except Refused as refused:
            if refused.code != "disk_space_insufficient" or not make_room(site, digest, HOME / commit):
                raise
        return release(commit, digest)
    except Refused as refused:
        refuse(refused.code, **refused.detail)
    except OSError as error:
        refuse("download_failed", type=type(error).__name__, next="Repeat the command. It goes on where it stopped.")


def owned(path):
    """Only root may change what root is about to use."""
    try:
        info = path.lstat()
    except OSError:
        refuse("release_file_missing", file=str(path))
    if info.st_uid != os.geteuid() or info.st_mode & 0o022 or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        folder = path if stat.S_ISDIR(info.st_mode) else path.parent
        refuse("release_folder_not_private", path=str(path),
               next=f"Run: sudo chown -R root:root {folder} && sudo chmod -R go-w {folder}. Then repeat the command.")
    return path


def check_release(folder, digest):
    """The digest covers the list, and the list covers every file."""
    if folder.resolve() != folder:
        refuse("release_folder_is_a_link", path=str(folder))
    owned(folder)
    def pinned(name, pin):
        data = owned(folder / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != pin:
            refuse("release_digest_mismatch" if name == "shipment.json" else "release_file_changed", file=name,
                   next="Compare the digest with the one that you were given, or download the release again.")
        return json.loads(data)
    index = pinned("shipment.json", digest)
    if index.get("schema") != "pirate.web2-release-shipment/1" or set(index["files"]) != FILES:
        refuse("release_kind_unsupported", next="Use a release with six files.")
    for name, row in index["files"].items():
        if owned(folder / name).stat().st_size != row["size"]:
            refuse("release_file_changed", file=name, next="Download the release again.")
    return pinned("bootstrap-body.json", index["files"]["bootstrap-body.json"]["sha256"])["files"]


def sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def install(folder, digest):
    """Take the program from the release. Complete or not there at all."""
    listed = check_release(folder, digest)
    pins = {path: pin for path, pin in listed.items() if path == SOURCE + NAME
            or re.fullmatch(re.escape(SOURCE) + r"web2-upgrade-host/[a-z]+\.py", path)}
    if SOURCE + NAME not in pins:
        refuse("release_has_no_upgrade_program")
    LIBRARY.mkdir(mode=0o755, exist_ok=True)
    target, stage = LIBRARY / digest, LIBRARY / ("." + digest)
    if target.is_dir():
        # The boot unit may need this copy, so never take it away.
        for path, pin in pins.items():
            if hashlib.sha256(owned(target / path.removeprefix(SOURCE)).read_bytes()).hexdigest() != pin:
                refuse("installed_program_changed", file=path)
        point(COMMAND, target / NAME)
        for path in (LIBRARY, LIBRARY.parent, COMMAND.parent):
            sync(path)
        return target / NAME
    shutil.rmtree(stage, ignore_errors=True)  # From a run that was killed.
    missing = dict(pins)
    with tarfile.open(folder / "release-primary.tar", "r|*") as archive:
        for member in archive:
            path = member.name.removeprefix("release/")
            if path not in missing or not member.isreg():
                continue
            data = archive.extractfile(member).read()
            if hashlib.sha256(data).hexdigest() != missing.pop(path):
                refuse("release_file_changed", file=path)
            file = stage / path.removeprefix(SOURCE)
            file.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
            file.write_bytes(data)
            file.chmod(0o755)
            sync(file)
            if not missing:
                break
    if missing:
        refuse("release_file_changed", file=sorted(missing)[0])
    for path in (stage / "web2-upgrade-host", stage):
        sync(path)
    # The next upgrade starts with this copy. The command comes last, but a repeat
    # through the old one works too.
    os.rename(stage, target)
    point(COMMAND, target / NAME)
    for path in (LIBRARY, LIBRARY.parent, COMMAND.parent):
        sync(path)
    return target / NAME


def point(command, program):
    link = command.with_name("." + command.name)
    link.unlink(missing_ok=True)
    link.symlink_to(program)
    os.replace(link, command)


def only_site(system):
    """The one community of this server, from its units."""
    names = [m[1] for path in system.glob("pirate-web2-agent-*.service")
             if (m := re.fullmatch(r"pirate-web2-agent-([a-z0-9][a-z0-9-]*)\.service", path.name))
             and (system / f"pirate-web2-{m[1]}.service").exists()]
    if len(names) != 1:
        refuse("site_not_found" if not names else "several_sites", sites=sorted(names), next=f"Name one: {USAGE}")
    return names[0]


def armed(site):
    return os.path.lexists(SYSTEM / f"community-upgrade-{site}.service")


def wait_after_failure(site):
    """For every failure of the boot unit, whatever failed. A person can repeat the
    command meanwhile, because no lock is held here."""
    if not armed(site):  # The switch is over and has removed the unit.
        print(json.dumps({"status": "recovery_ended", "next": "The switch is over, but the site does not answer. No further try comes. "
                          "Repeat the command to look again."}), file=sys.stderr, flush=True)
        return
    file = RUN / f"community-upgrade-{site}.failures"
    try:
        count = int(file.read_text()) + 1 if file.exists() else 1
        file.write_text(str(count))
    except (OSError, ValueError):
        count = ROUNDS
    # In the journal, because a unit that tries again never counts as failed.
    print(json.dumps({"status": "recovery_waits", "next": f"The site may be down. The next try comes in about {10 if count >= ROUNDS else 1} min. "
                      "The line above has the reason. If it stays the same, a person is needed: repeat the command and read its answer."}), file=sys.stderr, flush=True)
    if count >= ROUNDS:
        time.sleep(PAUSE)


def workers(prior, release):
    """What the owner has to do for the hosted Workers at Cloudflare, or nothing. This file of a release pins the code of
    both. harness/workers-update.ts hashes the same file. Nothing here may turn a finished upgrade into a failure."""
    def code(root):
        try:
            return hashlib.sha256((Path(root) / "source/harness/managed-configuration-delivery.ts").read_bytes()).hexdigest()
        except OSError:
            return None  # A release from before this file was shipped.
    old, new = code(prior), code(release["root"])
    if new is None or old == new:
        return {}
    return {"workers": {
        "reason": "worker_code_changed" if old else "earlier_worker_code_unknown", "sourceHead": release["sourceHead"],
        "command": f"node harness/workers-update.ts --install FOLDER --workers {new}",
        "next": "The site runs. Its Workers at Cloudflare " + ("still have the earlier code" if old else "may still have earlier code") +
                ", which goes on working with it. On the computer of the first installation, unpack the operator tools of this "
                "sourceHead and run the command there. FOLDER is the folder of the first installation."}}


def after_switch_silent(site, finished=True, timed_out=None):
    """Plain-words guidance once the switch crossed the point of no automatic return."""
    if timed_out == "private-playback":
        lead = "The new version is installed, but the check of private Live playback timed out."
    else:
        lead = ("The new version is installed, but the site does not answer." if finished else
                "The new version is installed, but its service did not finish starting.")
    logs = (f"journalctl -n 100 -u pirate-web2-{site}.service" if finished else
            f"journalctl -n 100 -u pirate-web2-{site}.service -u pirate-web2-agent-{site}.service")
    return (f"{lead} No data is lost. Read: {logs}. "
            f"If the cause is on this server (clock, disk space, or ports 80 and 443), fix it, start pirate-web2-{site}.service if it is stopped, and repeat this command. "
            f"If the cause is in the new release, check its container (docker ps -a --filter name=pirate-web2-{site}-gen-): if it stays Up or is only stopped after a reboot, install a repaired release with community-upgrade (the update verifies and starts a stopped container itself). "
            "Do not restore the pre-upgrade backup: a site with paid Live cannot be put back to that copy once the upgrade has finished; "
            "if neither works, return the site on a fresh server from an encrypted backup pulled before the upgrade (everything since that backup is lost). "
            'See the upgrade guide under "If the site does not answer after the upgrade".')


def upgrade(folder, digest, flags, site, units=None, give_up_live=None):
    units = dict(units) if units else {}
    if give_up_live is None:
        give_up_live = units.pop("giveUpLive", None)
    else:
        units.pop("giveUpLive", None)
    units = units or None
    sys.path.insert(0, str(Path(__file__).resolve().parent / "web2-upgrade-host"))
    from base import PYTHON, Stop, say
    from clean import clean
    from host import UNFINISHED, Host, clear_live_exception
    from owner import Approved
    from switch import Switch, check_primary
    site = site or only_site(SYSTEM)
    command = [PYTHON, "-I", "-B", str(Path(__file__).resolve()), str(folder), digest, "--site", site]
    asked = [*command, *sorted(flags - {"--continue"}),
             *(part for word, key in SPEECH.items() if units and key in units for part in (word, str(units[key]))),
             *(["--give-up-live", give_up_live] if give_up_live else [])]
    h, switching = Host(site, digest, command, asked), False
    h.continuing = "--continue" in flags
    h.give_up_live = give_up_live

    def finish(stage):
        prior_down = stage == "rolled_back" and bool(h.done.get("priorDown"))
        # The switch is over, so from here on Ctrl-C ends the command again.
        try:
            signal.signal(signal.SIGINT, stop_once)
            ok = (h.active(f"pirate-web2-{site}.service") and h.site_up()) if prior_down else h.site_answers()
            signal.signal(signal.SIGINT, signal.SIG_IGN)
        except KeyboardInterrupt:
            print(json.dumps({"error": "interrupted", "stage": stage, "next": f"The {'new' if stage == 'done' else 'old'} version is started, "
                              "but it has not answered yet. Repeat the command to look again."}), file=sys.stderr, flush=True)
            return 5
        reachable = h.reachable() if ok else False
        if ok and reachable is None:
            say(warning="public_address_not_checked", next="The site answers on this server. Check its Handshake address from another network.")
        elif ok and not reachable:
            say(warning="public_address_not_reached", next="The site answers on this server, but not at its public address from here. "
                "Some routers never allow that. Open the site from another network.")
        why = h.done.get("refused") if stage == "rolled_back" else None
        back = "The old version is back with its data. A repeat asks the owner for a new approval."
        back_down = "This upgrade was taken back. The site was down before and still is. Run a corrected release."
        back_silent = (f"The old version is back, but the site does not answer. No data is lost. "
                       f"Read: journalctl -n 100 -u pirate-web2-{site}.service. Check the clock, disk space, and ports 80 and 443, then repeat this command.")
        if stage == "rolled_back":
            text = back if ok else back_down if prior_down else back_silent
            guidance = {"next": " ".join(filter(None, [text, UNFINISHED.get(why)]))}
        elif not ok:
            guidance = {"next": after_switch_silent(site, finished=True)}
        else:
            guidance = {}
        say(status=stage, siteOk=ok, receipts=str(h.state / "receipts.jsonl"), **({"reason": why} if why else {}),
            **guidance,
            **(workers(h.facts.get("priorRoot", ""), h.done["release"]) if ok and stage == "done" and h.facts and "release" in h.done else {}))
        if ok and stage == "done":
            # The upgrade is over. From here on Ctrl-C ends only the clean-up.
            try:
                signal.signal(signal.SIGINT, stop_once)
                clean(h)
                signal.signal(signal.SIGINT, signal.SIG_IGN)
            except KeyboardInterrupt:
                say(status="clean_up_stopped", next="The new version runs. The next run of the command removes the rest.")
        return 4 if stage == "rolled_back" and (ok or prior_down) else 5 if not ok else 0

    try:
        h.open()
        stage, h.facts = h.stage(), h.done.get("facts")
        h.require_current_generation(exact=(stage in ("forward", "done")))
        if "--continue" not in flags:
            # Here and not in `install`, which can be the one of an older release.
            point(OPEN, LIBRARY / digest / "web2-upgrade-host/open.py")
        if h.facts:
            h.home = h.facts["stateRoot"]
        h.clear_copies()
        if stage == "done" or (stage == "rolled_back" and "--continue" in flags):
            check_primary(h, stage == "done")
            h.disarm()
            return finish(stage)
        web = f"pirate-web2-{site}.service"
        begun = "plan" in h.done and (stage != "ready" or bool(h.done.get("stopped")))
        if "--continue" in flags and not begun:
            if give_up_live or (isinstance(h.done.get("candidate"), dict) and "giveUpLive" in h.done["candidate"]):
                clear_live_exception(h, clear_prior_down=True, remove_stopped=True, remove_prior=True, drop_candidate=True)
                h.disarm()
                raise Stop("give_up_live_needs_fresh_attempt",
                           next="No upgrade has begun. Start a fresh attempt without --continue so the owner approves this Live again.")
            clear_live_exception(h, clear_prior_down=True, remove_prior=True)
        if "--continue" in flags and "plan" not in h.done:
            h.disarm()
            return 0
        if (flags & {"--check", "--names", "--update-ens-page", "--previous-ens-page"} or units or give_up_live) and begun:
            raise Stop("upgrade_has_begun", 5, stage=stage, next=f"Repeat it plainly: {shlex.join(['sudo', *command])}")
        h.hold_updates(begun)
        if not begun and "--continue" not in flags:
            if stage == "rolled_back":
                say(status="last_attempt_went_back", next="This run prepares a new attempt and asks the owner again.")
            clear_live_exception(
                h,
                clear_prior_down=True,
                remove_stopped=True,
                remove_prior=True,
                drop_refused=(stage == "rolled_back"),
                stage=("ready" if stage == "rolled_back" else None),
            )
            prepare = Approved(h, folder)
            page = flags & {"--update-ens-page", "--previous-ens-page"}
            prepare.all(next(iter(page), "--names" in flags), units)
            if "--check" in flags:
                say(status="checked", next="Nothing was stopped. Repeat without --check to ask the owner and upgrade.")
                return 0
            prepare.rest()
        for unit in (web, h.done["plan"]["agent"]):
            h.drop_stop_rule(unit)
        switching = True
        def begins():
            signal.signal(signal.SIGINT, goes_on)
            signal.signal(signal.SIGHUP, signal.SIG_IGN)
            if hasattr(h, "set_running"):
                h.set_running("switching")
        return finish(Switch(h, h.done["plan"], begins).run())
    except Stop as stop:
        if stop.reason == "upgrade_already_running":
            stop.facts.setdefault("next", f"It goes on by itself. After a reboot, watch it with: journalctl -fu {h.boot_unit()}")
        elif stop.facts.get("stage") == "forward":
            timed_out = stop.facts.get("action") if stop.reason == "command_timed_out" else None
            stop.facts.setdefault("next", after_switch_silent(site, finished=False, timed_out=timed_out))
        if stop.reason in ("upgrade_superseded", "upgrade_generation_outdated"):
            print(json.dumps({"error": stop.reason, **stop.facts}), file=sys.stderr, flush=True)
            return 1
        if stop.reason == "another_upgrade_is_unfinished":
            print(json.dumps({"error": stop.reason, **stop.facts}), file=sys.stderr, flush=True)
            return 5 if not switching and "--continue" in flags else 1
        if stop.reason == "upgrade_has_begun" or stop.status == 5:
            repeat = shlex.join(["sudo", *command])
        elif stop.reason == "web2_upgrade_ens_member_approval_required":
            changes = {"--names", "--update-ens-page", "--previous-ens-page"}
            repeat = shlex.join(["sudo", *(part for part in asked if part not in changes)])
        elif stop.reason == "names_already_installed" or "names" in h.done:
            repeat = shlex.join(["sudo", *(part for part in asked if part != "--names")])
        elif stop.reason in ("give_up_live_requires_down_site", "give_up_live_not_needed") and give_up_live:
            trimmed = []
            skip = False
            for part in asked:
                if skip:
                    skip = False
                elif part == "--give-up-live":
                    skip = True
                else:
                    trimmed.append(part)
            repeat = shlex.join(["sudo", *trimmed])
        else:
            repeat = h.repeat()
        print(json.dumps({"status" if stop.status == 3 else "error": stop.reason, **stop.facts, "repeat": repeat}), file=sys.stderr, flush=True)
        # A 1 ends the boot unit for good. Only the switch knows that the old site
        # runs. Anything before it, such as a lock that is taken, can pass.
        return 5 if stop.status == 1 and not switching and "--continue" in flags and stop.reason != "give_up_live_needs_fresh_attempt" else stop.status
    finally:
        h.unlock()


def main(argv):
    folder, digest, flags, site, units = arguments(argv)
    give_up_live = units.get("giveUpLive")
    if not (sys.flags.isolated and sys.dont_write_bytecode) or os.geteuid() != 0:
        refuse("run_as_root_with_python3_-I_-B")
    os.umask(0o022)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    signal.signal(signal.SIGHUP, signal.SIG_IGN if "--continue" in flags else stop_once)
    if isinstance(folder, str):
        folder = download(folder, digest, site)
        # Everything after this knows only the folder, also after a restart.
        argv = [str(folder), digest, *sorted(flags), *(part for word, key in SPEECH.items() if key in units for part in (word, str(units[key]))), *(["--give-up-live", give_up_live] if give_up_live else []), *(["--site", site] if site else [])]
    if Path(__file__).resolve() != LIBRARY / digest / NAME:
        try:
            program = install(folder, digest)
        except OSError as error:
            shutil.rmtree(LIBRARY / ("." + digest), ignore_errors=True)
            refuse("upgrade_program_not_installed", folder=str(LIBRARY), cause=errno.errorcode.get(error.errno, type(error).__name__),
                   next="Nothing was changed. Look at the free space of that disk, then repeat the command.")
        os.execv("/usr/bin/python3", ["/usr/bin/python3", "-I", "-B", str(program), *argv])
    try:
        status = upgrade(folder, digest, flags, site, units, give_up_live)
    except Exception as error:
        # The type is enough to report. The boot unit tries again after a 5.
        print(json.dumps({"error": "upgrade_failed", "type": type(error).__name__, "next": "Repeat the command."}), file=sys.stderr, flush=True)
        status = 5
    if status == 5 and "--continue" in flags:
        wait_after_failure(site)
    return status


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(interrupted())
