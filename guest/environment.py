# The project's setup and test scripts in the home of one agent job. Runs as
# root, outside the job. Arguments: action, job id.
#   put    stdin: JSON with setup, test and docker
#   get    stdout: the same JSON as the agent left it
import json
import os
import pathlib
import pwd
import sys

LIMIT = 64 * 1024
action, number = sys.argv[1:3]
if not number.isdigit():
    raise SystemExit("Invalid job")
home = pathlib.Path("/var/lib/mergeyard-jobs") / number / "home" / "environment"
if action == "put":
    values = json.load(sys.stdin)
    home.mkdir(mode=0o755)
    for name in ("setup", "test"):
        # End the last line, so that an agent can append to the file.
        text = values[name] + "\n" if values[name] else ""
        (home / (name + ".sh")).write_text(text, "utf8")
    if values["docker"]:
        (home / "docker").touch()
    user = pwd.getpwnam("myjob" + number)
    for path in (home, *home.iterdir()):
        os.chown(path, user.pw_uid, user.pw_gid)
else:
    out = {"docker": (home / "docker").exists()}
    for name in ("setup", "test"):
        path = home / (name + ".sh")
        data = path.read_bytes() if path.is_file() and not path.is_symlink() else b""
        if len(data) > LIMIT:
            print(name + ".sh is larger than 64 KiB.")
            sys.exit(3)
        try:
            out[name] = data.decode("utf8").strip()
        except UnicodeDecodeError:
            print(name + ".sh is not UTF-8 text.")
            sys.exit(3)
    json.dump(out, sys.stdout)
