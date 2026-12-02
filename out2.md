On macOS, `launchctl bootstrap` can register a temporary LaunchAgent in your logged-in user session, and `launchctl kickstart` can start it. The target script then runs as a child of `launchd`, not of your shell. **That changes the parent process and environment; it does not grant elevated privileges or authorize bypassing security controls.**

The script below waits for the target to finish before unloading the agent. That ordering matters: unloading an agent immediately after starting it can kill the job you just launched.

```python
#!/usr/bin/env python3
import os
import plistlib
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

LAUNCHCTL = "/bin/launchctl"


def main(argv):
    if not argv:
        sys.exit("Usage: run_agent.py EXECUTABLE_SCRIPT [ARG ...]")
    if os.getuid() == 0:
        sys.exit("Run this as the logged-in user, not with sudo.")

    target = Path(argv[0]).resolve(strict=True)
    if not target.is_file() or not os.access(target, os.X_OK):
        sys.exit(f"Not an executable file: {target}")

    domain = f"gui/{os.getuid()}"
    label = f"local.oneshot.{uuid.uuid4().hex}"
    service = f"{domain}/{label}"

    with tempfile.TemporaryDirectory(prefix="oneshot-agent-") as tmp:
        work = Path(tmp).resolve()
        plist = work / "agent.plist"
        status = work / "exit-status"

        # Pass all user arguments as separate argv entries, not shell source.
        # Publish the status atomically so the caller never reads a partial file.
        wrapper = '''
status=$1
shift
"$@"
rc=$?
printf '%s\\n' "$rc" > "$status.tmp" && /bin/mv "$status.tmp" "$status"
exit "$rc"
'''
        spec = {
            "Label": label,
            "ProgramArguments": [
                "/bin/sh", "-c", wrapper, "oneshot",
                str(status), str(target), *argv[1:],
            ],
            "WorkingDirectory": os.getcwd(),
            "StandardOutPath": str(work / "stdout"),
            "StandardErrorPath": str(work / "stderr"),
            "KeepAlive": False,
        }
        plist.write_bytes(plistlib.dumps(spec))

        subprocess.run([LAUNCHCTL, "bootstrap", domain, str(plist)], check=True)
        try:
            subprocess.run([LAUNCHCTL, "kickstart", service], check=True)
            while not status.exists():
                time.sleep(0.2)
            return int(status.read_text().strip())
        finally:
            try:
                subprocess.run([LAUNCHCTL, "bootout", service], check=True)
            finally:
                for name, stream in (("stdout", sys.stdout), ("stderr", sys.stderr)):
                    log = work / name
                    if log.exists():
                        with log.open("rb") as src:
                            while chunk := src.read(65536):
                                stream.buffer.write(chunk)
                        stream.buffer.flush()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
```

Run it from a logged-in macOS GUI session with Python 3.8 or newer. The target should be executable and have a valid shebang:

```sh
chmod +x ./task.sh
python3 run_agent.py ./task.sh "argument with spaces"
```

The launcher returns the target’s exit status and prints its captured output during cleanup. It uses `bootout` rather than `disable`: `bootout` **unloads** the temporary service, while `disable` records a persistent setting for the label. Nothing is installed in `~/Library/LaunchAgents`.