# Measure outside the disposable service. Never parse build output for scheduling.
import pathlib
import subprocess
import sys
import time

unit = sys.argv[sys.argv.index("--unit") + 1] + ".service"
group = pathlib.Path("/sys/fs/cgroup/mergeyardjobs.slice") / unit
peak = 0
job = subprocess.Popen(["/usr/bin/systemd-run", *sys.argv[1:]])
while job.poll() is None:
    try:
        stats = dict(line.split() for line in (group / "memory.stat").read_text().splitlines())
        # Include tmpfs, kernel and swapped memory. File-backed cache can be reclaimed.
        used = sum(int(stats[k]) for k in ("anon", "kernel", "shmem", "file_mapped"))
        swap = group / "memory.swap.current"
        if swap.exists():
            used += int(swap.read_text())
        peak = max(peak, used)
    except (OSError, KeyError, ValueError):
        pass  # The cgroup only exists while the service is running.
    time.sleep(0.25)
if job.returncode == 0 and peak:
    try:
        with open("/run/" + unit + ".peak", "w") as result:
            print((peak + 1048575) // 1048576, file=result)
    except OSError:
        pass  # Scheduling telemetry must never change the exit status.
sys.exit(job.returncode if job.returncode >= 0 else 1)
