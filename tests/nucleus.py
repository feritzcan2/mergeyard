"""Build the opt-in .NET example from a commit without exporting the whole checkout."""
import posixpath
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

repo, sha, project = sys.argv[1:]
if not re.fullmatch("[a-f0-9]{40}", sha):
    raise SystemExit("Expected a pinned sample commit")


def git(*args):
    return subprocess.check_output(["git", "-C", repo, *args])


# No per-developer settings, test data, build products or unrelated test projects.
pending = [project]
seen = set()
while pending:
    path = pending.pop()
    if path in seen:
        continue
    if not re.fullmatch(r"(apis|aspire|libraries)/(src|test)/[\w.-]+/[\w.-]+\.csproj", path):
        raise SystemExit("Unexpected sample project reference")
    seen.add(path)
    root = ET.fromstring(git("show", sha + ":" + path))
    for node in root.iter("ProjectReference"):
        if "Include" in node.attrib:
            ref = node.attrib["Include"].replace("\\", "/")
            pending.append(posixpath.normpath(posixpath.join(posixpath.dirname(path), ref)))

config = ET.fromstring(git("show", sha + ":nuget.config"))
if config.find(".//packageSourceCredentials") is not None:
    raise SystemExit("Do not send package credentials to the test guest")
for source in config.findall("packageSources/add"):
    if not re.fullmatch(r"https://[\w.-]+/[\w./-]+", source.get("value", "")):
        raise SystemExit("Unexpected package source in the sample")

paths = ["Directory.Build.props", "Directory.Packages.props", "global.json", "nuget.config"]
for path in sorted(seen):
    paths.extend([path, ":(glob)" + posixpath.dirname(path) + "/**/*.cs"])
subprocess.run(
    ["git", "-C", repo, "archive", "--format=tar.gz", "--prefix=repo/", sha, "--", *paths],
    check=True,
)
