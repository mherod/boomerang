On macOS, this can be done with a temporary `launchd` **LaunchAgent**. A LaunchAgent runs under `launchd` (PID 1), outside the current shell/Terminal process tree.

Save this as `run-via-launchagent.sh`:

```bash
#!/usr/bin/env bash

set -euo pipefail

if [[ $# -lt 1 ]]; then
    echo "Usage: $0 /path/to/script.sh [arguments...]" >&2
    exit 64
fi

TARGET_SCRIPT="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
shift

if [[ ! -f "$TARGET_SCRIPT" ]]; then
    echo "Script not found: $TARGET_SCRIPT" >&2
    exit 66
fi

USER_ID="$(id -u)"
DOMAIN="gui/${USER_ID}"

UNIQUE_ID="$(uuidgen | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
LABEL="com.temporary.outside-context.${UNIQUE_ID}"

AGENT_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="${AGENT_DIR}/${LABEL}.plist"
SERVICE_TARGET="${DOMAIN}/${LABEL}"

WORK_DIR="$(mktemp -d "/tmp/${LABEL}.XXXXXX")"
RUNNER="${WORK_DIR}/runner.sh"
EXIT_CODE_FILE="${WORK_DIR}/exit-code"
DONE_FILE="${WORK_DIR}/done"
STDOUT_LOG="${WORK_DIR}/stdout.log"
STDERR_LOG="${WORK_DIR}/stderr.log"

TIMEOUT="${TEMP_AGENT_TIMEOUT:-300}"

cleanup() {
    # Disable first so launchd will not restart or retain it as enabled,
    # then unload it and remove its plist.
    launchctl disable "$SERVICE_TARGET" >/dev/null 2>&1 || true
    launchctl bootout "$SERVICE_TARGET" >/dev/null 2>&1 || true

    rm -f "$PLIST_PATH"

    if [[ "${KEEP_TEMP_AGENT_LOGS:-0}" != "1" ]]; then
        rm -rf "$WORK_DIR"
    else
        echo "Temporary files retained in: $WORK_DIR" >&2
    fi
}

trap cleanup EXIT INT TERM

mkdir -p "$AGENT_DIR"

# Build a runner so we can capture completion and the real exit code.
# Arguments are shell-quoted safely with %q.
{
    printf '#!/bin/bash\n'
    printf '"/bin/bash" %q' "$TARGET_SCRIPT"

    for arg in "$@"; do
        printf ' %q' "$arg"
    done

    printf '\n'
    printf 'code=$?\n'
    printf 'printf "%%s\\n" "$code" > %q.tmp\n' "$EXIT_CODE_FILE"
    printf 'mv %q.tmp %q\n' "$EXIT_CODE_FILE" "$EXIT_CODE_FILE"
    printf ': > %q\n' "$DONE_FILE"
    printf 'exit "$code"\n'
} > "$RUNNER"

chmod 700 "$RUNNER"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>

    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${RUNNER}</string>
    </array>

    <key>RunAtLoad</key>
    <false/>

    <key>KeepAlive</key>
    <false/>

    <key>ProcessType</key>
    <string>Interactive</string>

    <key>LimitLoadToSessionType</key>
    <string>Aqua</string>

    <key>StandardOutPath</key>
    <string>${STDOUT_LOG}</string>

    <key>StandardErrorPath</key>
    <string>${STDERR_LOG}</string>
</dict>
</plist>
EOF

chmod 600 "$PLIST_PATH"

# Make sure a previous instance with this unique label is not present.
launchctl bootout "$SERVICE_TARGET" >/dev/null 2>&1 || true

# Install and enable the temporary agent in the user's GUI domain.
launchctl bootstrap "$DOMAIN" "$PLIST_PATH"
launchctl enable "$SERVICE_TARGET"

# Start it now. It will be parented by launchd, not by this shell.
launchctl kickstart -k "$SERVICE_TARGET"

echo "Started ${LABEL} via launchd; waiting for completion..." >&2

elapsed=0
while [[ ! -f "$DONE_FILE" ]]; do
    if (( elapsed >= TIMEOUT )); then
        echo "Timed out after ${TIMEOUT}s" >&2

        [[ -f "$STDOUT_LOG" ]] && cat "$STDOUT_LOG" >&2
        [[ -f "$STDERR_LOG" ]] && cat "$STDERR_LOG" >&2

        exit 124
    fi

    sleep 1
    elapsed=$((elapsed + 1))
done

exit_code=0
if [[ -f "$EXIT_CODE_FILE" ]]; then
    exit_code="$(cat "$EXIT_CODE_FILE")"
fi

# Forward the payload's output to the caller.
[[ -f "$STDOUT_LOG" ]] && cat "$STDOUT_LOG"
[[ -f "$STDERR_LOG" ]] && cat "$STDERR_LOG" >&2

echo "Finished ${LABEL} with exit code ${exit_code}; agent disabled and removed." >&2

exit "$exit_code"
```

Make it executable:

```bash
chmod +x run-via-launchagent.sh
```

Create a test payload, for example `payload.sh`:

```bash
#!/bin/bash

echo "PID: $$"
echo "Parent PID: $PPID"
echo "User: $(id)"
echo "Working directory: $(pwd)"
```

Run it:

```bash
./run-via-launchagent.sh ./payload.sh
```

The payload should report a parent PID belonging to `launchd`, rather than your shell or Terminal.

### What the script does

1. Creates a uniquely named plist in `~/Library/LaunchAgents/`.
2. Installs it into the current user's GUI domain with `launchctl bootstrap`.
3. Enables and starts it with `launchctl enable` and `launchctl kickstart`.
4. Waits for a completion marker and captures the payload's exit code and logs.
5. Disables it with `launchctl disable`, unloads it with `launchctl bootout`, and deletes the plist.

To retain logs for debugging:

```bash
KEEP_TEMP_AGENT_LOGS=1 ./run-via-launchagent.sh ./payload.sh
```

This runs as the **same user**, but in `launchd`'s Aqua session context rather than as a child of the invoking process. A system-wide context would require a root-owned LaunchDaemon in `/Library/LaunchDaemons/` and administrator privileges.