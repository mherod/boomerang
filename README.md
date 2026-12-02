# unsandboxyourself

Run a macOS executable or script via a temporary `launchd` LaunchAgent in the logged-in user's GUI (`Aqua`) session, outside the caller's shell/Terminal process tree.

> **Note:** Running a job under `launchd` changes the parent process (`PPID`) and session environment to the user's `gui/<uid>` Aqua session; it runs as the **same user** and does not grant elevated privileges or bypass security controls.

## Quick Start

```bash
chmod +x ./payload.sh
bun ./src/cli.ts ./payload.sh "argument with spaces"
```

Or run the CLI executable directly:

```bash
./src/cli.ts --timeout 60 --verbose ./payload.sh --flag-for-payload
```

## CLI Usage

```text
Usage: unsandboxyourself [options] [--] <executable> [args...]

Options:
  -t, --timeout <seconds>   Timeout in seconds (default: 300, 0 = no timeout)
                            [env: TEMP_AGENT_TIMEOUT]
      --no-timeout          Disable timeout
  -C, --cwd <dir>           Working directory for the job (default: current directory)
  -e, --env <KEY=VALUE>     Set an environment variable for the job (repeatable)
  -k, --keep-logs           Retain temporary directory (plist & logs) after exit
                            [env: KEEP_TEMP_AGENT_LOGS=1]
      --label-prefix <str>  Label prefix for temporary LaunchAgent (default: local.oneshot)
  -v, --verbose             Print LaunchAgent lifecycle messages to stderr
  -h, --help                Show this help message
```

Option parsing stops at the first positional `<executable>` or `--`, so all arguments after `<executable>` are forwarded verbatim via `ProgramArguments` without shell interpolation.

### Environment Variables

- `TEMP_AGENT_TIMEOUT`: Default timeout in seconds (`0` disables timeout; default `300`).
- `KEEP_TEMP_AGENT_LOGS=1`: Retain the temporary directory (`agent.plist`, `stdout.log`, `stderr.log`, `exit-status`) for debugging and print its path to stderr.

### Exit Codes

| Exit Code | Meaning |
| --- | --- |
| Target's exit code | Job completed normally |
| `64` | Invalid CLI usage or option value |
| `66` | Target executable or working directory not found |
| `77` | Refused to run as `root` (`uid === 0`) |
| `124` | Job exceeded configured timeout |
| `126` | Target exists but is not an executable regular file |
| `130` / `143` | Interrupted by `SIGINT` / `SIGTERM` (agent booted out and cleaned up) |

## Programmatic API

```ts
import { runViaLaunchAgent } from "./src/index.ts";

const result = await runViaLaunchAgent({
  target: "./payload.sh",
  args: ["argument with spaces"],
  timeoutSeconds: 120,
  keepLogs: false,
});

console.log(result.exitCode);
```

## Unified Design (`out.md` + `out2.md`)

This implementation combines the strongest patterns from both prototypes:

- **Ephemeral private workspace (from `out2.md` + `out.md` permissions):** Keeps `agent.plist`, `exit-status`, `stdout.log`, and `stderr.log` inside a `0700` temp directory (`0600` plist) and never installs anything into `~/Library/LaunchAgents`.
- **Injection-safe argv execution & single atomic status file (from `out2.md`):** Passes target and user arguments directly in `ProgramArguments` to an inline `/bin/sh -c` wrapper and publishes the exit code atomically via `mv -f`.
- **Clean `launchctl` lifecycle without override-DB pollution (from `out2.md`):** Uses `bootstrap` -> `kickstart` -> `bootout`, intentionally avoiding `enable`/`disable` so launchd's persistent disabled-services database is never polluted with UUID labels.
- **Full plist fidelity (combined):** Preserves `WorkingDirectory` (`out2.md`), sets `RunAtLoad: false`, `KeepAlive: false`, `ProcessType: Interactive`, and `LimitLoadToSessionType: Aqua` (`out.md`), and serializes XML 1.0 plists with strict escaping (`out2.md`).
- **Timeout, signals, and log retention (from `out.md`):** Enforces configurable timeout (`124`), cleans up via `bootout` on `SIGINT`/`SIGTERM`, and supports `--keep-logs` / `KEEP_TEMP_AGENT_LOGS=1`.
- **Low-latency completion & binary-safe streaming (upgraded from `out2.md`):** Uses `fs.watch` with a fallback poller instead of a 1s sleep loop, and streams `stdout`/`stderr` in 64 KiB binary chunks while remaining quiet by default unless `--verbose` is set.
