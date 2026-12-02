# unsandboxyourself

Run a macOS executable or script via a temporary `launchd` LaunchAgent in the logged-in user's GUI (`Aqua`) session, outside the caller's shell/Terminal process tree.

> **Note:** Running a job under `launchd` changes the parent process (`PPID`) and session environment to the user's `gui/<uid>` Aqua session; it runs as the **same user** and does not grant elevated privileges or bypass security controls.

## Quick Start

Requires macOS, [Bun](https://bun.sh), and an active GUI login for your user. The execution host must permit `launchctl` to manage jobs in that session; a sandboxed host may require its own execution approval.

From the project directory, try the built-in speech command:

```bash
bun ./src/cli.ts say "hello"
```

`say` normally prints nothing to the terminal. A successful run exits with status `0`. To see the LaunchAgent lifecycle and limit the run to 15 seconds:

```bash
bun ./src/cli.ts --timeout 15 --verbose say "hello"
```

For your own script:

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

Put launcher options before the executable. A bare name such as `say` resolves to a matching file in the caller's working directory first, then to a command on the caller's `PATH`. Use an absolute path, such as `/usr/bin/say`, to select a specific executable.

The job uses the LaunchAgent session's environment plus any explicit `--env` values; it does not inherit the caller's complete shell environment. Its stdout and stderr are collected in files and forwarded when the job finishes, times out, or is interrupted.

### Working Directory

Jobs inherit the directory from which you invoke the CLI, including a repository subdirectory. `--cwd` overrides the job's working directory; a relative override is resolved from the calling directory. Relative executable paths still resolve from the calling directory, independently of `--cwd`.

For example, starting in this project's root:

```bash
bun ./src/cli.ts /bin/pwd
cd test
bun ../src/cli.ts /bin/pwd
bun ../src/cli.ts --cwd .. /bin/pwd
cd ..
```

These print the project root, its `test` directory, and the project root again.

### Git Commands

Git uses the job's working directory to find the repository. Review and stage your changes first, then run the usual commit and push commands through the launcher:

```bash
bun ./src/cli.ts --timeout 120 --env "PATH=$PATH" git commit -S -m "docs: clarify command context"
bun ./src/cli.ts --timeout 120 --env "PATH=$PATH" git push
```

The explicit `PATH` makes the caller's command search path available to Git hooks and signing helpers. Git's configured signing, authentication, and hooks still apply. Other environment values must be passed explicitly when needed, and the CLI does not forward interactive terminal input. Execution-host approval may still be required to start the LaunchAgent.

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
| `launchctl`'s nonzero status | LaunchAgent bootstrap or kickstart failed before the target could complete |

## Troubleshooting

### `Bootstrap failed: 5: Input/output error`

Exit `5` does not identify a single cause. It can also be returned when `launchd` refuses a sandboxed caller, even when the GUI session exists and the plist is valid. Run as your normal logged-in user. If your execution host denies `launchctl`, use that host's approval flow; running this CLI with `sudo` is unsupported.

Retain the generated plist and any logs to inspect a failed run:

```bash
bun ./src/cli.ts --timeout 15 --verbose --keep-logs say "hello"
```

The CLI prints the private temporary directory. Check its `agent.plist` with `plutil -lint`, and check the GUI session with `launchctl print "gui/$(id -u)"`. A valid plist and an existing session do not prove that the caller has permission to load a job. No target output or `exit-status` file is expected if bootstrap fails before the job starts.

`--keep-logs` retains the temporary files for inspection; it does not keep a successfully loaded agent running after completion. Remove the printed directory when you have finished debugging.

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

## Development and CI

GitHub Actions runs the tests and typechecking on every pull request and every push to `main`. The workflow uses macOS 15 and Bun 1.4.4, with dependencies pinned by `package-lock.json`. It can also be started manually from the Actions tab.

To run the same checks locally on macOS with Bun 1.4.4:

```bash
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org
npm test -- --max-concurrency 2
npm run typecheck
```

The tests use macOS's `plutil` and a simulated launchctl client. They do not require a live GUI LaunchAgent or play audio; the `say "hello"` example remains a manual smoke test in your logged-in GUI session.

## Unified Design (`out.md` + `out2.md`)

This implementation combines the strongest patterns from both prototypes:

- **Ephemeral private workspace (from `out2.md` + `out.md` permissions):** Keeps `agent.plist`, `exit-status`, `stdout.log`, and `stderr.log` inside a `0700` temp directory (`0600` plist) and never installs anything into `~/Library/LaunchAgents`.
- **Injection-safe argv execution & single atomic status file (from `out2.md`):** Passes target and user arguments directly in `ProgramArguments` to an inline `/bin/sh -c` wrapper and publishes the exit code atomically via `mv -f`.
- **Clean `launchctl` lifecycle without override-DB pollution (from `out2.md`):** Uses `bootstrap` -> `kickstart` -> `bootout`, intentionally avoiding `enable`/`disable` so launchd's persistent disabled-services database is never polluted with UUID labels.
- **Full plist fidelity (combined):** Preserves `WorkingDirectory` (`out2.md`), sets `RunAtLoad: false`, `KeepAlive: false`, `ProcessType: Interactive`, and `LimitLoadToSessionType: Aqua` (`out.md`), and serializes XML 1.0 plists with strict escaping (`out2.md`).
- **Timeout, signals, and log retention (from `out.md`):** Enforces configurable timeout (`124`), cleans up via `bootout` on `SIGINT`/`SIGTERM`, and supports `--keep-logs` / `KEEP_TEMP_AGENT_LOGS=1`.
- **Low-latency completion & binary-safe output (upgraded from `out2.md`):** Uses `fs.watch` with a fallback poller instead of a 1s sleep loop, then forwards captured `stdout`/`stderr` in 64 KiB binary chunks during cleanup. Lifecycle messages are quiet by default unless `--verbose` is set.
