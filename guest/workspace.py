# Private workspace of one coding job. Runs as root, outside the job's units.
#
#   open <id>              stdin: size line, JSON edits, then the source archive
#   collect <id>           stdout: JSON list of the changed files
#   own <id>               return files created by root or containers to the job
#   close <id>             remove the workspace and its user
#
# The agent owns source/ including its own .git. The baseline used to compute
# the change lives in base.git, which the agent's user cannot read or write.
import base64
import fcntl
import hashlib
import json
import os
import pathlib
import pwd
import re
import shutil
import stat
import subprocess
import sys

ROOT = pathlib.Path("/var/lib/mergeyard-jobs")
MAX_FILES = 100
MAX_BYTES = 8 * 1024 * 1024


def fail(message):
    # A marked line lets the engine tell a rejected change from a broken guest.
    print("workspace: " + message)
    sys.exit(3)


def git(job, *args, data=None, index=None):
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": "/nonexistent",
        "GIT_DIR": str(job / "base.git"),
        "GIT_WORK_TREE": str(job / "source"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_ATTR_NOSYSTEM": "1",
        "GIT_LITERAL_PATHSPECS": "1",
        "LC_ALL": "C",
    }
    if index:
        env["GIT_INDEX_FILE"] = str(index)
    done = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
         "-c", "core.safecrlf=false", "-c", "advice.addEmbeddedRepo=false", *args],
        cwd=job / "source", env=env, input=data, capture_output=True,
    )
    if done.returncode:
        raise RuntimeError(done.stderr.decode("utf8", "replace")[-600:])
    return done.stdout


def parent(source, name):
    # Resolve every directory without following links.
    path = source
    parts = name.split("/")
    for part in parts:
        if part in ("", ".", "..") or part.lower() == ".git":
            fail("Invalid path in the saved change: " + name)
    for part in parts[:-1]:
        path = path / part
        if path.is_symlink() or (path.exists() and not path.is_dir()):
            fail("A saved change crosses a link: " + name)
    return path / parts[-1]


def blob(data):
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def replace_text(target, change):
    if target.is_symlink() or not target.is_file():
        fail("A saved change no longer applies: " + change["path"])
    source = target.read_bytes().decode("utf8")
    if hashlib.sha256(source.replace("\r\n", "\n").encode()).hexdigest() != change["source"]:
        fail("A saved change no longer applies: " + change["path"])
    before, after = change["before"], change["after"]
    if source.count(before) == 0:
        ending = "\r\n" if "\r\n" in source else "\n"
        before, after = [t.replace("\r\n", "\n").replace("\n", ending) for t in (before, after)]
    if not before or source.count(before) != 1:
        fail("A saved change no longer applies: " + change["path"])
    target.write_bytes(source.replace(before, after, 1).encode("utf8"))


def apply(source, edits, normalized):
    for change in edits:
        name = change["path"]
        target = parent(source, name)
        if "source" in change:
            replace_text(target, change)
            continue
        exists = target.is_symlink() or target.exists()
        if exists and (target.is_symlink() or not target.is_file()):
            fail("A saved change no longer applies: " + name)
        current = normalized(name, target) if exists else None
        if current != change.get("base"):
            fail("A saved change no longer applies: " + name)
        if change.get("content") is None:
            target.unlink()
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(base64.b64decode(change["content"], validate=True))
        target.chmod(0o755 if change["mode"] == "100755" else 0o644)


def header():
    # Read unbuffered. The archive that follows belongs to tar.
    line = b""
    while not line.endswith(b"\n"):
        byte = os.read(0, 1)
        if not byte or len(line) > 20:
            raise SystemExit("Invalid input")
        line += byte
    left, parts = int(line), []
    while left:
        part = os.read(0, min(left, 1 << 20))
        if not part:
            raise SystemExit("Invalid input")
        parts.append(part)
        left -= len(part)
    return json.loads(b"".join(parts))


def extract(source):
    subprocess.run(
        ["tar", "--exclude=*/._*", "--no-same-owner", "--no-same-permissions",
         "-xzf", "-", "--strip-components=1", "-C", str(source)],
        stdin=0, check=True,
    )


def open_job(job, user):
    edits = header()
    ROOT.mkdir(mode=0o711, exist_ok=True)
    if job.exists():
        fail("The workspace already exists.")
    subprocess.run(
        ["useradd", "--system", "--no-create-home", "--home-dir", str(job / "home"),
         "--shell", "/bin/bash", user], check=True, capture_output=True,
    )
    prepare(job, edits)
    own(job, user)
    # The agent gets its own ordinary repository with one starting commit.
    script = (
        "git init -q && git add -A -f . && "
        "git -c user.name=MergeYard -c user.email=agent@mergeyard.invalid "
        "commit -q --allow-empty -m 'Pull request head'"
    )
    subprocess.run(
        ["runuser", "-u", user, "--", "env", "-i", "PATH=/usr/bin:/bin",
         "HOME=" + str(job / "home"), "bash", "-ec", script],
        cwd=job / "source", check=True, stdout=subprocess.DEVNULL,
    )


def prepare(job, edits):
    job.mkdir(mode=0o711)
    for name in ("source", "home", "tmp", "logs"):
        (job / name).mkdir(mode=0o700)
    extract(job / "source")
    shutil.rmtree(job / "source" / ".git", ignore_errors=True)
    subprocess.run(["git", "init", "-q", "--bare", str(job / "base.git")],
                   check=True, env={"PATH": "/usr/bin:/bin", "HOME": "/nonexistent"})
    (job / "base.git").chmod(0o700)
    git(job, "config", "core.bare", "false")
    # Changing the owner or an attribute alone does not make a file modified.
    git(job, "config", "core.trustctime", "false")
    git(job, "config", "core.checkStat", "minimal")
    if edits:
        def normalized(name, target):
            # The attributes of the checkout decide the stored line endings.
            return git(job, "hash-object", "--path=" + name, "--", str(target)).decode().strip()
        apply(job / "source", edits, normalized)
    # Files ignored by .gitignore can still be tracked upstream.
    git(job, "add", "--all", "--force", "--", ".")


def own(job, user):
    for name in ("source", "home", "tmp", "logs"):
        subprocess.run(["chown", "-hR", user + ":" + user, "--", str(job / name)], check=True)
    # The agent sees this as /tmp. apt and other services use it under their own user.
    (job / "tmp").chmod(0o1777)


def names(raw):
    return [os.fsdecode(n) for n in raw.split(b"\0") if n]


def collect(job):
    source = job / "source"
    # Look at names and sizes first. Nothing large is read or hashed.
    touched = names(git(job, "diff-files", "--name-only", "--no-renames", "-z"))
    touched += names(git(job, "ls-files", "--others", "--exclude-standard", "-z"))
    touched = sorted(set(touched))
    if len(touched) > 5000:
        fail("More than %d changed files. Remove generated files or ignore them." % MAX_FILES)
    total = 0
    for name in touched:
        if name.endswith("/"):
            fail("Nested Git repositories cannot be submitted: " + name)
        try:
            info = (source / name).lstat()
        except (FileNotFoundError, NotADirectoryError):
            continue
        if stat.S_ISLNK(info.st_mode):
            fail("Symbolic links cannot be submitted: " + name)
        if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
            fail("Only regular files can be submitted: " + name)
        total += info.st_size if stat.S_ISREG(info.st_mode) else 0
        # Untouched files can appear here when only their timestamp moved.
        if total > 4 * MAX_BYTES:
            fail("The change exceeds 8 MB. Remove generated files or ignore them.")
    # Work on a copy so a rejected submission leaves the baseline intact.
    index = job / "base.git" / "submit.index"
    shutil.copyfile(job / "base.git" / "index", index)
    base = git(job, "write-tree").decode().strip()
    try:
        rows = staged(job, base, index, touched)
    finally:
        index.unlink(missing_ok=True)
    if len(rows) > MAX_FILES:
        fail("%d changed files exceed the limit of %d. Remove generated files or ignore them."
             % (len(rows), MAX_FILES))
    out, size, shown = [], 0, 0
    for path, old_mode, new_mode, old, new in rows:
        if any(ord(c) < 32 or ord(c) == 127 or 0xD800 <= ord(c) <= 0xDFFF for c in path):
            fail("A file name is not valid UTF-8 text.")
        if new_mode == "160000" or old_mode == "160000":
            fail("Submodules cannot be changed: " + path)
        if new_mode == "120000" or old_mode == "120000":
            fail("Symbolic links cannot be submitted: " + path)
        item = {"path": path, "mode": new_mode, "base": None if set(old) == {"0"} else old,
                "content": None, "before": None}
        if new_mode != "000000":
            size += int(git(job, "cat-file", "-s", new))
            if size > MAX_BYTES:
                fail("The change exceeds 8 MB. Remove generated files or ignore them.")
            data = git(job, "cat-file", "blob", new)
            if blob(data) != new:
                fail("Could not read a changed file: " + path)
            item["content"] = base64.b64encode(data).decode()
        old_size = int(git(job, "cat-file", "-s", old)) if item["base"] else 0
        # Previous text is only shown for review.
        if item["base"] and old_size <= 512 * 1024 and shown + old_size <= MAX_BYTES // 2:
            shown += old_size
            item["before"] = base64.b64encode(git(job, "cat-file", "blob", old)).decode()
        out.append(item)
    json.dump(out, sys.stdout)


def staged(job, base, index, touched):
    if touched:
        git(job, "update-index", "--add", "--remove", "--replace", "-z", "--stdin",
            data=b"".join(os.fsencode(n) + b"\0" for n in touched), index=index)
    raw = git(job, "diff-index", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", base,
              index=index)
    fields = raw.split(b"\0")
    rows = []
    for meta, path in zip(fields[0::2], fields[1::2]):
        old_mode, new_mode, old, new, _ = meta.decode().lstrip(":").split(" ")
        try:
            name = path.decode("utf8")
        except UnicodeDecodeError:
            fail("A file name is not valid UTF-8 text.")
        rows.append((name, old_mode, new_mode, old, new))
    return rows


def close(job, user):
    pathlib.Path("/etc/sudoers.d/mergeyard-" + job.name).unlink(missing_ok=True)
    if job.is_dir() and not job.is_symlink():
        shutil.rmtree(job)
    try:
        pwd.getpwnam(user)
    except KeyError:
        return
    subprocess.run(["pkill", "-KILL", "-u", user], check=False)
    subprocess.run(["userdel", user], check=True, capture_output=True)


def main():
    action, number = sys.argv[1:3]
    if not re.fullmatch(r"[0-9]{1,18}", number):
        raise SystemExit("Invalid job")
    job = ROOT / number
    user = "myjob" + number
    # A cancelled job can still be unpacking here when its cleanup starts.
    lock = open("/run/mergeyard-%s.lock" % number, "w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    if action == "open":
        open_job(job, user)
    elif action == "collect":
        collect(job)
    elif action == "own":
        own(job, user)
    elif action == "close":
        close(job, user)
        os.unlink(lock.name)
    else:
        raise SystemExit("Unknown action")


if __name__ == "__main__":
    main()
