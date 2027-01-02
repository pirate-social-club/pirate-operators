import grp, os, platform, pwd, stat, subprocess, sys
from pathlib import Path

def check(ok):
    if not ok:
        sys.exit("Cannot verify the setup account. Stop and check the host or use a fresh server.")

def exists(lookup, name):
    try:
        lookup(name)
        return True
    except KeyError:
        return False

if __name__ != "__main__":
    sys.exit("Use the reviewed block in an interactive SSH session.")
install = sys.argv[0] == "-c"
command = sys.stdin.read() if install else """if ! test -x "$HOME/.pirate-install/open"; then
    echo "No completed setup handoff. Repeat the original block." >&2
    exit 1
fi
exec "$HOME/.pirate-install/open"
"""
os.umask(0o077)
check(os.getuid() == os.geteuid() and os.getgid() == os.getegid())
if os.getuid():
    check(install and os.getgid())
    os.execve("/bin/sh", ["sh", "-c", command], os.environ)

name = "pirate-setup"
root, parent = Path("/root"), Path("/home")
home, state = parent / name, root / ".pirate-install"
opener = state / "open"
shell = "/usr/sbin/nologin"
for directory in (root, parent):
    s = directory.lstat()
    check(stat.S_ISDIR(s.st_mode) and not s.st_uid and not s.st_mode & 0o022)
info = platform.freedesktop_os_release()
check(Path.home() == root and (info.get("ID"), info.get("VERSION_ID")) == ("ubuntu", "24.04"))
check(platform.machine() == "x86_64" and sys.version_info >= (3, 11))
run = "/usr/sbin/runuser"
check(all(os.access(tool, os.X_OK) for tool in (run, shell, "/usr/bin/passwd", "/usr/bin/setpriv", "/usr/sbin/useradd")))
fresh = not os.path.lexists(state)
if fresh:
    check(install and not os.path.lexists(home) and not exists(pwd.getpwnam, name) and not exists(grp.getgrnam, name))
else:
    s = state.lstat()
    check(not s.st_uid and s.st_mode == stat.S_IFDIR | 0o700)
    check(os.path.lexists(opener) and exists(pwd.getpwnam, name) and exists(grp.getgrnam, name) and os.path.lexists(home))
    s = opener.lstat()
    check(not s.st_uid and s.st_mode == stat.S_IFREG | 0o500 and s.st_nlink == 1)

try:
    tty = os.open("/dev/tty", os.O_RDWR)
except OSError:
    sys.exit("Use an interactive SSH terminal to approve setup.")
for fd in range(3):
    os.dup2(tty, fd)
action = "Create a locked local account and private home for" if fresh else "Verify and reuse the local account"
print(action, name, "and run setup as that user without sudo? Type yes to continue.", flush=True)
if os.read(tty, 64) != b"yes\n":
    sys.exit("Cancelled.")
if fresh:
    try:
        subprocess.run(["/usr/sbin/useradd", "-m", "-U", "-K", "HOME_MODE=0700", "-s", shell,
                        "-d", str(home), name], check=True)
    except subprocess.CalledProcessError:
        sys.exit("Account creation did not finish. Check the host before retrying.")

user, group, folder = pwd.getpwnam(name), grp.getgrnam(name), home.lstat()
uid, gid = user.pw_uid, user.pw_gid
status = subprocess.check_output(["/usr/bin/passwd", "-S", name], text=True)
check(status.split()[:2] == [name, "L"])
check(uid >= 1000 and gid >= 1000 and group.gr_gid == gid and not group.gr_mem
      and pwd.getpwuid(uid) == user and grp.getgrgid(gid) == group
      and os.getgrouplist(name, gid) == [gid] and user.pw_shell == shell and user.pw_dir == str(home)
      and folder.st_uid == uid and folder.st_gid == gid and folder.st_mode == stat.S_IFDIR | 0o700)
identity = (uid, gid, folder.st_dev, folder.st_ino)
if install:
    # Only the pasted -c argument goes into the root command. The download
    # body came from stdin and is never part of the saved program.
    source = "#!/usr/bin/python3 -ISB\nexpected = " + repr(identity) + "\n" + sys.orig_argv[3]
    if fresh:
        state.mkdir(mode=0o700)
        with opener.open("x") as out:
            out.write(source)
            out.flush()
            os.fsync(out.fileno())
            os.fchmod(out.fileno(), 0o500)
    check(opener.read_text() == source)
else:
    check(identity == expected)

os.chdir("/")
path = "/usr/bin:/bin"
os.closerange(3, os.sysconf("SC_OPEN_MAX"))
guard = f"""set -eu
test "$(id -u)" = {uid} && test "$(id -G)" = {gid} || exit 1
cd "$HOME"
"""
os.execve(run, [run, "--pty", "-u", name, "--", "/usr/bin/env", "-i", "PATH=" + path,
                "HOME=" + str(home), "USER=" + name, "LOGNAME=" + name, "/usr/bin/setpriv",
                "--no-new-privs", "/bin/sh", "-c", guard + command], {"PATH": path})
