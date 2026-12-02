# Boomerang

Run a command through a temporary macOS LaunchAgent and get its output and exit status back. For developers who need a command to run in their logged-in GUI session, outside the calling shell's process tree.

[![CI](https://github.com/mherod/boomerang/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mherod/boomerang/actions/workflows/ci.yml)

**[Get started](#quick-start)** · [CLI reference](#cli-usage) · [Bun API](#programmatic-api) · [Troubleshooting](#troubleshooting)

## Quick Start

You'll need macOS with an active GUI login, [Bun 1.4.4](https://bun.com/docs/installation) (the CI version), and [Node.js with npm](https://nodejs.org/en/download). Run as your normal user; root is unsupported.

Install the current source from `main` and run your first command:

```bash
git clone https://github.com/mherod/boomerang.git
cd boomerang
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org
npm start -- --timeout 15 /bin/echo "hello"
```

The command prints:

```text
hello
```

Output arrives after the job finishes, and this example exits with status `0`. `npm start --` forwards the remaining arguments to the CLI; `bun ./src/cli.ts` is the equivalent source entrypoint.

> Running under `launchd` changes the parent process and session environment. The job runs as the **same user**; it does not grant elevated privileges or bypass security controls. Your execution host must permit `launchctl` to manage your GUI session. If bootstrap fails, follow the host's approval flow and see [troubleshooting](#troubleshooting).

## Installation

The quick start runs directly from the checkout. To make the CLI available from any directory, link it using a user-writable npm global prefix whose `bin` directory is on your `PATH`:

```bash
npm link --offline --ignore-scripts
boomerang --help
boomerang --timeout 15 /bin/echo "hello"
```

The command is **`boomerang`**. The original **`unsandboxyourself`** command remains available as an alias, and the npm package name remains `unsandboxyourself`. These instructions use the source checkout, not an assumed registry release. Keep the checkout in place while using the linked commands.

## Features

- **Keep command context:** literal arguments, the caller's working directory, and explicit environment values.
- **Get a definite result:** captured binary stdout and stderr, the target's exit status, configurable timeouts, and cancellation.
- **Inspect or embed the run:** retained plists and logs, a typed Bun API, and injectable launchctl and output handlers.

## CLI Usage

```text
Usage: boomerang [options] [--] <executable> [args...]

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

Put launcher options before `<executable>`. Parsing stops at the first positional argument or `--`; everything after the executable belongs to that command. Arguments are passed as separate argv entries, without interpolation into the launcher's shell wrapper. If you need pipes or other shell syntax, invoke a shell explicitly.

A bare name such as `say` resolves to a matching file in the caller's working directory first, then to a command on the caller's `PATH`. Use an absolute path, such as `/usr/bin/say`, to select a specific executable. Scripts must be executable regular files with a suitable interpreter, such as a shebang.

The job uses the LaunchAgent session's environment plus explicit `--env` values. It does not inherit the caller's complete shell environment or interactive terminal input. Stdout and stderr are collected separately and forwarded when the job finishes, times out, or is interrupted; this is not a live terminal session.

Timeouts accept non-negative seconds, including fractions; `0` and `--no-timeout` disable the limit. Label prefixes must start with an ASCII letter or digit and contain only ASCII letters, digits, `.`, `-`, and `_`.

### Executables and Scripts

Try the built-in speech command from the project directory:

```bash
bun ./src/cli.ts say "hello"
bun ./src/cli.ts --timeout 15 --verbose say "hello"
```

`say` normally prints nothing to the terminal; a successful run exits with status `0`. The second command adds lifecycle messages and a 15-second limit.

For an existing `payload.sh` script, make it executable first:

```bash
chmod +x ./payload.sh
bun ./src/cli.ts ./payload.sh "argument with spaces"
```

Or run the CLI executable directly:

```bash
./src/cli.ts --timeout 60 --verbose ./payload.sh --flag-for-payload
```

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

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `TEMP_AGENT_TIMEOUT` | No | `300` | Non-negative seconds. Empty uses the default; `0` disables the timeout. |
| `KEEP_TEMP_AGENT_LOGS` | No | `false` | `1` or `true` (case-insensitive, whitespace trimmed) retains the temporary files and prints their directory to stderr. Other values are false. |

The CLI reads these from its own environment before parsing arguments. A valid `--timeout` or `--no-timeout` overrides the timeout setting; `--keep-logs` enables retention. Invalid non-empty `TEMP_AGENT_TIMEOUT` values fail before CLI options are parsed. The programmatic API uses its options directly instead of these CLI environment variables.

Use `--env` for values the **target command** needs. Repeat it for multiple values; the last occurrence of a key wins:

```bash
bun ./src/cli.ts --timeout 15 --env GREETING=hello /usr/bin/printenv GREETING
```

Environment names must be non-empty and cannot contain `=` or NUL bytes; values cannot contain NUL bytes. The caller's `PATH` is used to locate a bare executable, but must be passed explicitly if child processes need that same search path.

### Exit Codes

| Exit Code | Meaning |
| --- | --- |
| Target's exit code | Job completed normally |
| `1` | Unexpected launcher error or invalid recorded exit status |
| `64` | Invalid usage, option, plist value, or unsupported platform |
| `66` | Target executable or working directory not found |
| `77` | Refused to run as `root` (`uid === 0`) |
| `124` | Job exceeded configured timeout |
| `126` | Target exists but is not an executable regular file |
| `130` / `143` | Interrupted by `SIGINT` / `SIGTERM`; cleanup attempts to unload the agent |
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

| Symptom | What to check |
| --- | --- |
| Executable not found (`66`) | Use an absolute path or check the caller's `PATH`. Relative target paths resolve from the calling directory. |
| Target is not executable (`126`) | Check that it is a regular file, has execute permission, and has a suitable interpreter. |
| Child tools cannot be found | Pass `--env "PATH=$PATH"`; the job does not inherit your complete shell environment. |
| No output while the command runs | Output is buffered until completion. Interactive prompts are unsupported. |
| Timeout (`124`) | Inspect retained logs, then increase `--timeout` or deliberately use `--no-timeout`. |

## Programmatic API

For Bun applications, save this as `example.ts` in the project root and run `bun example.ts`:

```ts
import { runViaLaunchAgent } from "./src/index.ts";

const result = await runViaLaunchAgent({
  target: "/bin/echo",
  args: ["hello"],
  timeoutSeconds: 15,
});

process.exitCode = result.exitCode;
```

The default output handlers forward the captured bytes to the current process. The result contains `exitCode`, `timedOut`, `aborted`, `label`, `service`, and `workDir` (the retained directory, or `null`). A target's nonzero exit, timeout, or cancellation returns a result. Validation and launchctl failures throw `LaunchAgentError`, which includes `code` and `exitCode`; other I/O failures can throw ordinary errors.

<details>
<summary>Runner options and integration helpers</summary>

Only `target` is required. Options are passed directly to `runViaLaunchAgent`; the CLI environment defaults do not apply here.

| Option | Type / default | Purpose |
| --- | --- | --- |
| `target` | Required `string` | Executable name or path. |
| `args` | `string[]`, `[]` | Literal target arguments. |
| `cwd` | `string`, `process.cwd()` | Job's working directory. |
| `resolveBaseDir` | `string`, `process.cwd()` | Base for resolving the executable independently of `cwd`. |
| `timeoutSeconds` | Non-negative `number`, `300` | Seconds; `0` or `null` disables the limit. |
| `keepLogs` | `boolean`, `false` | Retain the plist, logs, and status file. |
| `verbose` | `boolean`, `false` | Emit lifecycle and cleanup diagnostics. |
| `labelPrefix` | `string`, `"local.oneshot"` | Prefix for the unique service label; same validation as the CLI. |
| `env` | String-to-string map, no additions | Explicit job environment values. |
| `signal` | Optional `AbortSignal` | Cancel the run; an ordinary abort returns exit `130`. |
| `stdout`, `stderr` | Writable stream or async byte callback; process streams | Receive captured `Uint8Array` chunks during cleanup. |
| `log` | Message callback; writes to stderr | Receive lifecycle, timeout, and retained-directory messages. |
| `processType` | `"Interactive"` | Also accepts `Standard`, `Background`, or `Adaptive`. |
| `limitLoadToSessionType` | `"Aqua"` | Also accepts `Background`, `LoginWindow`, `StandardIO`, or `System`; the runner still addresses `gui/<uid>`. |
| `launchctl` | System `LaunchctlClient` | Inject a client for integration or testing. |
| `pollIntervalMs` | Positive `number`, `100` | Fallback interval for observing completion. |
| `tempBaseDir` | `string`, OS temporary directory | Existing parent for the private workspace. |
| `platform`, `uid` | Current process values | Test injection points; changing these does not grant permissions. |

The [public exports](src/index.ts) also include the [CLI parser and `runCli`](src/cli.ts), [error codes and signal helpers](src/errors.ts), [system launchctl client](src/launchctl.ts), [executable resolver and defaults](src/runner.ts), and [XML/plist builders and their input types](src/plist.ts). The plist helpers validate XML values and expose the full `LaunchAgentPlistSpec` for integrations that build their own plist.

</details>

## Development and CI

[GitHub Actions](https://github.com/mherod/boomerang/actions/workflows/ci.yml) runs the tests and typechecking on every pull request and every push to `main`. The [workflow](.github/workflows/ci.yml) uses macOS 15 and Bun 1.4.4, with dependencies pinned by `package-lock.json`. It can also be started manually from the Actions tab.

To run the same checks locally on macOS with Bun 1.4.4:

```bash
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org
npm test -- --max-concurrency 2
npm run typecheck
```

The tests use macOS's `plutil` and a simulated launchctl client. They do not require a live GUI LaunchAgent or play audio; the `say "hello"` example remains a manual smoke test in your logged-in GUI session.

There is no separate build or lint script: Bun runs the TypeScript source directly. Maintainer changes land on `main`; external contributions can use a pull request with passing CI. Keep behaviour changes covered by tests and update the relevant examples. Report bugs or propose changes in [GitHub Issues](https://github.com/mherod/boomerang/issues), including the command, exit status, and relevant diagnostics with private values removed.

The source is split into [CLI parsing](src/cli.ts), [job lifecycle](src/runner.ts), [launchctl invocation](src/launchctl.ts), [plist serialization](src/plist.ts), and [errors](src/errors.ts), with a [public entrypoint](src/index.ts) and [tests](test/).

## Unified Design (`out.md` + `out2.md`)

The [first prototype](out.md) and [second prototype](out2.md) record the design's origins. The implementation and tests define current behaviour:

- **Ephemeral private workspace (from `out2.md` + `out.md` permissions):** Keeps `agent.plist`, `exit-status`, `stdout.log`, and `stderr.log` inside a `0700` temp directory (`0600` plist) and never installs anything into `~/Library/LaunchAgents`.
- **Injection-safe argv execution & single atomic status file (from `out2.md`):** Passes target and user arguments directly in `ProgramArguments` to an inline `/bin/sh -c` wrapper and publishes the exit code atomically via `mv -f`.
- **Clean `launchctl` lifecycle without override-DB pollution (from `out2.md`):** Uses `bootstrap` -> `kickstart` -> `bootout`, intentionally avoiding `enable`/`disable` so launchd's persistent disabled-services database is never polluted with UUID labels.
- **Full plist fidelity (combined):** Preserves `WorkingDirectory` (`out2.md`), sets `RunAtLoad: false`, `KeepAlive: false`, `ProcessType: Interactive`, and `LimitLoadToSessionType: Aqua` (`out.md`), and serializes XML 1.0 plists with strict escaping (`out2.md`).
- **Timeout, signals, and log retention (from `out.md`):** Enforces configurable timeout (`124`), attempts `bootout` on completion or `SIGINT`/`SIGTERM`, and supports `--keep-logs` / `KEEP_TEMP_AGENT_LOGS=1`. Cleanup failures are reported with `--verbose` and do not replace the target's exit status.
- **Low-latency completion & binary-safe output (upgraded from `out2.md`):** Uses `fs.watch` with a fallback poller instead of a 1s sleep loop, then forwards captured `stdout`/`stderr` in 64 KiB binary chunks during cleanup. Lifecycle messages are quiet by default unless `--verbose` is set.

## License

This repository does not currently declare a license in a `LICENSE` file or in `package.json`.
