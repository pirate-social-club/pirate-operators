"""The clean-up after an upgrade, on real files in a temporary folder. Only the
service account, Docker and the site's answer are stand-ins. Used by
test/web2-upgrade-host.test.ts."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

LINUX = Path(__file__).resolve().parents[2] / "deploy/linux"
sys.path.insert(0, str(LINUX / "web2-upgrade-host"))
import account  # noqa: E402
import base  # noqa: E402
import clean  # noqa: E402
import download  # noqa: E402
import host  # noqa: E402
import machine  # noqa: E402
import prepare  # noqa: E402

spec = importlib.util.spec_from_file_location("cli", LINUX / "web2-upgrade-host-cli.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
os.umask(0o077)  # The real program refuses folders that others can change.


class Cut(BaseException):
    """The power fails."""


class Site:
    """Setup installed version 1, upgrades brought 2 to 5. Version 5 runs. One
    attempt went back, and one release was only prepared."""
    ROWS = {"2": 2, "3": 3, "4": 4, "back": 5, "5": 5, "only": 6}

    def __init__(self, folder):
        self.top, self.healthy, self.docker_images, self.in_use, self.slept = Path(folder), True, {"image-1"}, set(), []
        self.docker_answers = True
        for name in ("setup/site", "records", "system", "downloads", "releases", "plans", "maintenance/backups", "maintenance/restore-preserved/x"):
            (self.top / name).mkdir(parents=True, mode=0o700)
        for unit in ("pirate-web2-agent-site.service", "pirate-web2-site.service"):
            (self.top / "system" / unit).write_text(
                f"ExecStart={self.top}/releases/5/toolchain/node --import x {self.top}/releases/5/web2-service-boot.ts {self.top}/service.json\n")
        self.release("1")
        self.backup("gen1-to-gen2", 1)
        for name, generation in self.ROWS.items():
            state, digest = self.state(name), self.digest(name)
            state.mkdir(parents=True, mode=0o700)
            self.tree(self.work(name) / "inbox", {"image.tar": 9000})
            self.tree(self.work(name) / "review-2", {"operation-config.json": 10})
            self.tree(self.top / "downloads" / self.commit(name), {"image.tar": 9000, "shipment.json": 10})
            self.release(name)
            self.docker_images.add("image-" + name)
            stage = {"back": "rolled_back", "only": "ready"}.get(name, "done")
            prior = {"2": "1", "3": "2", "4": "3", "only": "5"}.get(name, "4")
            (state / "steps.json").write_text(json.dumps({
                "stage": stage, "attempt": 1, "release": {"sourceHead": self.commit(name), "root": str(self.root(name))}, "receive": True, "verify": {"imageId": digest},
                "image": {"daemonImage": "image-" + name}, "parent": "x", "place": {"root": str(self.root(name))}, "owner": {},
                "facts": {"generation": generation - 1, "nextGeneration": generation, "priorRoot": str(self.root(prior)), "origin": "https://site",
                          "bindingDirectory": str(self.top / "plans"), "maintenanceDirectory": str(self.top / "maintenance")}}))
            if name != "only":
                self.backup(f"gen{generation - 1}-to-gen{generation}", name)
        self.completed(5, "gen4-to-gen5", "5")

    digest = staticmethod(lambda name: (name.encode().hex() * 32)[:64])
    commit = staticmethod(lambda name: (name.encode().hex() * 20)[:40])
    def state(self, name): return self.top / "records/site" / self.digest(name)[:16]
    def work(self, name): return self.top / "setup/site/upgrades" / self.digest(name)[:16]
    def root(self, name): return self.top / "releases" / str(name)
    def row(self, name): return json.loads((self.state(name) / "steps.json").read_bytes())
    def backup_path(self, hop, name): return self.top / "maintenance/backups" / f"site-{hop}-{self.digest(str(name))[:16]}"
    def backup(self, hop, name): self.tree(self.backup_path(hop, name), {"database.sqlite": 9000, "web2-pre-migration-backup.json": 10})

    def completed(self, generation, hop, name):
        (self.top / "plans/web2-upgrade-completed.json").write_text(json.dumps(
            {"generation": generation, "backupManifestPath": str(self.backup_path(hop, name) / "web2-pre-migration-backup.json")}))

    def tree(self, folder, files):
        folder.mkdir(parents=True, mode=0o700)
        for name, size in files.items():
            (folder / name).write_bytes(b"x" * size)

    def release(self, name):
        self.tree(self.root(name) / "source/deep", {f"{n}.ts": 10 for n in range(12)})
        for path in (self.root(name) / "source/deep", self.root(name) / "source", self.root(name)):
            path.chmod(0o555)  # As the receiver seals it.

    def whole(self, name):
        return len(list((self.root(name) / "source/deep").glob("*"))) == 12 if self.root(name).exists() else False

    def docker(self, *args, check=True):
        image, there = args[-1], args[-1] in self.docker_images
        if not self.docker_answers:
            return mock.Mock(returncode=1, stderr=b"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?")
        if args[1] == "rm" and there and image not in self.in_use:
            self.docker_images.discard(image)
            return mock.Mock(returncode=0, stderr=b"")
        return mock.Mock(returncode=0 if args[1] == "inspect" and there else 1,
                         stderr=b"" if there else b"Error response from daemon: No such image: " + image.encode())

    @contextlib.contextmanager
    def server(self, name="5", *, real_health=False):
        """The command for one release, on this server."""
        with contextlib.ExitStack() as stack:
            for module, key, value in (
                    (machine, "RECORDS", self.top / "records"), (machine, "SETUP", self.top / "setup"), (host, "SYSTEM", self.top / "system"),
                    (clean, "SYSTEM", self.top / "system"), (clean, "HOME", self.top / "downloads"), (account, "UID", os.getuid()),
                    (base.time, "sleep", self.slept.append),
                    (os, "fsync", lambda _: None),  # A cut is an exception here, so nothing waits for the disk.
                    (base, "STEP", 4096), (base, "STEP_FILES", 5)):
                stack.enter_context(mock.patch.object(module, key, value))
            if not real_health:
                stack.enter_context(mock.patch.object(clean, "healthy", lambda *_: self.healthy))
            self.out = io.StringIO()
            stack.enter_context(mock.patch("sys.stdout", self.out))
            h = host.Host("site", self.digest(name))
            h.done = self.row(name) if (h.state / "steps.json").exists() else {}
            h.as_service = lambda args, *_, **__: account.files([str(a) for a in args])
            h.active, h.docker = lambda _: True, self.docker
            yield h

    def clean(self, name="5", busy=None):
        with self.server(name) as h:
            return clean.clean(h, busy)

    def everything(self):
        return {str(path.relative_to(self.top)): None if path.is_dir() else path.read_bytes() for path in self.top.rglob("*")}, set(self.docker_images)


class CleanUp(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.s = Site(folder.name)

    def another(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return Site(folder.name)

    def tidy(self, s):
        """The version that runs, the one before it, and what a way back reads."""
        for name in ("4", "5", "1"):
            self.assertTrue(s.whole(name), name)
        self.assertEqual(sorted(p.name for p in (s.top / "releases").iterdir()), ["1", "4", "5"])
        self.assertEqual(s.docker_images, {"image-1", "image-4", "image-5"})
        self.assertEqual([p.name for p in (s.top / "maintenance/backups").iterdir()], [s.backup_path("gen4-to-gen5", "5").name])
        self.assertEqual(len(list(s.backup_path("gen4-to-gen5", "5").iterdir())), 2)
        self.assertTrue((s.top / "maintenance/restore-preserved/x").exists(), "what members did before a restore is not ours")
        self.assertEqual(list((s.top / "downloads").iterdir()), [])
        for name in s.ROWS:
            row, kept = s.row(name), name in ("4", "5")
            self.assertEqual((s.work(name) / "review-2/operation-config.json").exists(), kept, name)
            self.assertFalse((s.work(name) / "inbox").exists())
            self.assertEqual(("place" in row, "image" in row, "receive" in row, "leaving" in row), (kept, kept, False, False), name)
        self.assertNotIn("owner", s.row("only"), "a repeat asks the owner again")

    def test_it_keeps_two_versions_and_what_a_way_back_needs(self):
        self.assertTrue(self.s.clean())
        self.tidy(self.s)
        before = self.s.everything()
        self.assertTrue(self.s.clean())
        self.assertEqual(self.s.everything(), before, "a second run changes nothing")

    def test_a_superseded_upgrade_is_cleaned_like_a_finished_one(self):
        (self.s.state("4") / "steps.json").write_text(json.dumps({**self.s.row("4"), "stage": "superseded", "supersededBy": self.s.digest("5")}))
        self.assertTrue(self.s.clean())
        self.tidy(self.s)
        self.assertEqual(self.s.row("4")["stage"], "superseded")

    def test_a_power_cut_at_any_deletion_leaves_no_half_copy_that_counts(self):
        real = {name: getattr(os, name) for name in ("unlink", "rmdir", "rename", "replace", "ftruncate")}
        def cut_at(s, number):
            count = [0]
            def counted(name):
                def act(*args, **options):
                    count[0] += 1
                    if count[0] == number:
                        raise Cut(name)
                    return real[name](*args, **options)
                return act
            with contextlib.ExitStack() as stack:
                for name in real:
                    stack.enter_context(mock.patch.object(os, name, counted(name)))
                try:
                    s.clean()
                except Cut:
                    return True
            return False
        number = 0
        while True:
            number += 1
            s = self.another()
            if not cut_at(s, number):
                break
            for name in s.ROWS:
                row = s.row(name)
                if "place" in row:
                    self.assertTrue(s.whole(name), (number, name))
                if "receive" in row:
                    self.assertEqual((s.work(name) / "inbox/image.tar").stat().st_size, 9000)
            for path in (s.top / "releases").iterdir():
                self.assertTrue(path.name.startswith(".gone-") or s.whole(path.name), (number, path.name))
            self.assertTrue(s.clean())
            self.tidy(s)
        self.assertGreater(number, 60)

    def test_a_release_that_is_placed_again_after_a_cut_stays(self):
        """Its record still says that the first copy was leaving."""
        s = self.s
        row = {**s.row("5"), "leaving": {"root": str(s.root("5")), "image": "image-5", "work": str(s.work("5"))}}
        (s.state("5") / "steps.json").write_text(json.dumps(row))
        self.assertTrue(s.clean())
        self.assertTrue(s.whole("5") and s.work("5").exists() and "image-5" in s.docker_images)

    def test_any_doubt_keeps_everything(self):
        def journal(name): return lambda s: (s.top / "plans" / name).write_text("{}")
        def change(name, **values): return lambda s: (s.state(name) / "steps.json").write_text(json.dumps({**s.row(name), **values}))
        def unit(s):
            path = s.top / "system/pirate-web2-site.service"
            path.write_text(path.read_text().replace("releases/5", "releases/1"))
        for name, doubt in (("upgrade journal", journal("web2-upgrade-journal.json")), ("restore journal", journal("web2-restore-journal.json")),
                            ("no answer", lambda s: setattr(s, "healthy", False)), ("unfinished", change("back", stage="undo")),
                            ("stopped in ready", change("only", stage="ready", stopped=True)),
                            ("went back by hand", change("only", stage="done")), ("the first version runs", unit),
                            ("another completion", lambda s: s.completed(4, "gen3-to-gen4", "4")),
                            ("no completion", lambda s: (s.top / "plans/web2-upgrade-completed.json").unlink())):
            with self.subTest(name):
                s = self.another()
                doubt(s)
                before = s.everything()
                self.assertFalse(s.clean())
                self.assertEqual(s.everything(), before)

    def test_without_the_named_backup_no_backup_goes(self):
        self.s.completed(5, "gen4-to-gen5", "elsewhere")
        self.s.clean()
        self.assertEqual(len(list((self.s.top / "maintenance/backups").iterdir())), 6)

    def test_with_two_communities_nothing_shared_goes(self):
        (self.s.top / "system/pirate-web2-agent-other.service").touch()
        images = set(self.s.docker_images)
        self.assertTrue(self.s.clean())
        self.assertTrue(all(self.s.whole(name) for name in ("1", *self.s.ROWS)))
        self.assertEqual((self.s.docker_images, len(list((self.s.top / "downloads").iterdir()))), (images, 6))
        self.assertIn("place", self.s.row("2"), "the record still finds the copy later")

    def test_an_image_in_use_stays_until_it_is_free(self):
        self.s.in_use.add("image-2")
        self.assertTrue(self.s.clean())
        self.assertIn("image-2", self.s.docker_images)
        self.s.in_use.clear()
        self.assertTrue(self.s.clean())
        self.tidy(self.s)

    def test_an_image_is_not_forgotten_while_docker_does_not_answer(self):
        self.s.docker_answers = False
        images = set(self.s.docker_images)
        self.assertTrue(self.s.clean())
        self.assertEqual(self.s.docker_images, images)
        self.assertEqual(set(json.loads(self.s.out.getvalue().splitlines()[-1])["imagesLeft"]), images - {"image-1", "image-4", "image-5"})
        self.s.docker_answers = True
        self.assertTrue(self.s.clean())
        self.tidy(self.s)

    def test_the_release_of_the_first_setup_stays_after_the_command_ran_with_it(self):
        """That run said that the site already runs it, or stopped before, for example on a full disk."""
        for stopped in (False, True):
            with self.subTest(stopped=stopped):
                s = self.another()
                s.state("1").mkdir(mode=0o700)
                s.tree(s.work("1") / "inbox", {"image.tar": 9000})
                (s.state("1") / "steps.json").write_text(json.dumps({
                    "release": {"sourceHead": s.commit("1"), "root": str(s.root("1"))}, "receive": True, "image": {"daemonImage": "image-1"},
                    **({} if stopped else {"parent": "x", "place": {"root": str(s.root("1"))},
                                           "facts": {**s.row("2")["facts"], "priorRoot": str(s.root("1"))}})}))
                for _ in (1, 2):  # The second run no longer finds the copies of version 2.
                    self.assertTrue(s.clean())
                    self.tidy(s)
                self.assertIn("image", s.row("1"))

    def test_before_the_second_upgrade_no_image_is_guessed(self):
        """The version before is the first one, and no record names its image."""
        for name in ("2", "3", "4"):
            (self.s.state(name) / "steps.json").unlink()
            self.s.state(name).rmdir()
        images = set(self.s.docker_images)
        self.assertTrue(self.s.clean())
        self.assertEqual(self.s.docker_images, images)
        self.assertTrue(self.s.whole("4") and self.s.whole("1"))

    def test_large_files_shrink_in_steps_and_links_are_not_followed(self):
        s, unlink = self.s, os.unlink
        outside = s.top / "outside"
        s.tree(outside, {"kept": 9000})
        os.symlink(outside, s.work("2") / "inbox/folder")
        os.symlink(outside / "kept", s.work("2") / "inbox/file")
        os.link(outside / "kept", s.work("2") / "inbox/second-name")
        def small(name, *, dir_fd=None):
            info = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            self.assertTrue(info.st_size <= 4096 or info.st_nlink > 1, f"{name} goes in one piece")
            unlink(name, dir_fd=dir_fd)
        with mock.patch.object(os, "unlink", small):
            self.assertTrue(s.clean())
        self.tidy(s)
        self.assertEqual((outside / "kept").stat().st_size, 9000)

    def test_a_full_disk_lets_old_versions_go_before_the_next_upgrade(self):
        s, checks = self.s, []
        s.ROWS = {name: n for name, n in s.ROWS.items() if name != "only"}
        with s.server("only") as h:
            copy = prepare.Copy(h, s.top / "downloads" / s.commit("only"))
            def check():
                checks.append(s.whole("3"))
                base.require(not checks[-1], "disk_space_insufficient")
            copy.room(check)
            self.assertEqual(checks, [True, False])
            self.assertTrue(s.whole("only") and (s.work("only") / "inbox/image.tar").exists(), "the upgrade that is being prepared")
            self.assertEqual([p.name for p in (s.top / "downloads").iterdir()], [s.commit("only")])
            with self.assertRaises(base.Stop):
                copy.room(lambda: base.require(False, "disk_space_insufficient"))
            with self.assertRaises(base.Stop):
                copy.room(lambda: base.require(False, "disk_space_unknown"))

    def test_a_full_disk_lets_old_versions_go_before_the_download(self):
        """The real download program, with a disk that has room once version 3 is gone."""
        s, commit = self.s, "c" * 40
        files = {name: name.encode() for name in download.FILES}
        index = json.dumps({"schema": "pirate.web2-release-shipment/1", "files": {
            name: {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()} for name, data in files.items()}}).encode()
        def fetch(_opener, url, target, *_):
            target.write_bytes(files[url.rpartition("/")[2]])
        for healthy in (False, True):
            with self.subTest(healthy=healthy), s.server():
                s.healthy = healthy
                (s.top / "downloads" / commit).mkdir(mode=0o755, exist_ok=True)
                (s.top / "downloads" / commit / "shipment.json").write_bytes(index)
                room = lambda _: mock.Mock(free=0 if s.root("3").exists() else 1 << 40)
                with (mock.patch.object(host.Host, "as_service", lambda _, args, *__, **___: account.files([str(a) for a in args])),
                      mock.patch.object(host.Host, "active", lambda *_: True), mock.patch.object(host.Host, "docker", lambda _, *a, **o: s.docker(*a, **o)),
                      mock.patch.object(base, "UID", os.getuid()), mock.patch.object(cli, "SYSTEM", s.top / "system"),
                      mock.patch.object(download, "HOME", s.top / "downloads"), mock.patch.object(download, "fetch", fetch),
                      mock.patch.object(download.shutil, "disk_usage", room), mock.patch("sys.stderr", io.StringIO()) as said):
                    ask = lambda: cli.download(commit, hashlib.sha256(index).hexdigest(), None)
                    if healthy:
                        folder = ask()
                        self.assertEqual({path.name for path in folder.iterdir()}, {"shipment.json", *files})
                    else:
                        with self.assertRaises(SystemExit):
                            ask()
                        self.assertEqual(json.loads(said.getvalue())["error"], "disk_space_insufficient")
                        self.assertTrue(s.whole("3"))
        self.assertTrue(s.whole("4") and s.whole("5"))
        self.assertFalse(s.root("3").exists())

    def test_there_is_a_pause_after_each_image(self):
        s, real = self.s, self.s.docker
        def docker(*args, **options):
            if args[1] == "rm":
                s.slept.append("rm")
            return real(*args, **options)
        s.docker = docker
        self.assertTrue(s.clean())
        after = [s.slept[n + 1] for n, what in enumerate(s.slept) if what == "rm"]
        self.assertEqual((len(after), min(after) >= clean.IMAGE_PAUSE), (4, True))

    def test_a_failure_is_a_warning(self):
        self.s.docker = mock.Mock(side_effect=base.Stop("command_failed"))
        self.assertFalse(self.s.clean())
        self.assertIn('"warning": "old_versions_not_removed"', self.s.out.getvalue())

    def test_the_warning_names_the_folder_and_why(self):
        s, folder = self.s, self.s.top / "downloads"
        folder.chmod(0o777)  # As one that another account made.
        self.assertFalse(s.clean())
        said = json.loads(s.out.getvalue().splitlines()[-1])
        self.assertEqual((said["warning"], said["reason"], said["path"]), ("old_versions_not_removed", "download_folder_unsafe", str(folder)))
        self.assertIn("The site is not affected. Use a folder that only you can change", said["next"])
        self.assertTrue(any(folder.iterdir()))
        # The same before a download, where the records of the site cannot be used.
        for error, reason, path in ((OSError(13, "x", str(folder)), "PermissionError", str(folder)),
                                    (base.Stop("directory_unsafe", path="/records"), "directory_unsafe", "/records")):
            with (self.subTest(reason=reason), mock.patch.object(host.Host, "open", mock.Mock(side_effect=error)),
                  mock.patch("sys.stdout", io.StringIO()) as out):
                self.assertFalse(cli.make_room("site", "0" * 64, None))
                said = json.loads(out.getvalue())
                self.assertEqual((said["reason"], said["path"]), (reason, path))


if __name__ == "__main__":
    unittest.main()
