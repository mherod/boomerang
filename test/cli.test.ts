import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LABEL_PREFIX,
  DEFAULT_TIMEOUT_SECONDS,
  EXIT_CODES,
  HELP_TEXT,
  LaunchAgentError,
  parseCliArgs,
  runCli,
} from "../src/index.ts";

describe("CLI argument parsing", () => {
  test("parses help flag", () => {
    expect(parseCliArgs(["--help"], {})).toEqual({ kind: "help" });
    expect(parseCliArgs(["-h"], {})).toEqual({ kind: "help" });
  });

  test("applies defaults and preserves all arguments after target verbatim", () => {
    const parsed = parseCliArgs(
      ["./script.sh", "--help", "-t", "5", "--unknown-flag", "arg with spaces"],
      {},
    );

    expect(parsed).toEqual({
      kind: "run",
      options: {
        target: "./script.sh",
        args: ["--help", "-t", "5", "--unknown-flag", "arg with spaces"],
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
        cwd: undefined,
        env: undefined,
        keepLogs: false,
        verbose: false,
        labelPrefix: DEFAULT_LABEL_PREFIX,
      },
    });
  });

  test("supports -- separator for targets starting with a hyphen", () => {
    const parsed = parseCliArgs(["-v", "--", "-weird.sh", "--flag"], {});
    expect(parsed).toEqual({
      kind: "run",
      options: {
        target: "-weird.sh",
        args: ["--flag"],
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
        cwd: undefined,
        env: undefined,
        keepLogs: false,
        verbose: true,
        labelPrefix: DEFAULT_LABEL_PREFIX,
      },
    });
  });

  test("parses all launcher options in both space-separated and = forms", () => {
    const parsed = parseCliArgs(
      [
        "--timeout=45.5",
        "-C",
        "/tmp",
        "-e",
        "FOO=bar=baz",
        "--env=EMPTY=",
        "--keep-logs",
        "--label-prefix=com.example.temp",
        "-v",
        "./run.sh",
        "one",
      ],
      {},
    );

    expect(parsed).toEqual({
      kind: "run",
      options: {
        target: "./run.sh",
        args: ["one"],
        timeoutSeconds: 45.5,
        cwd: "/tmp",
        env: { FOO: "bar=baz", EMPTY: "" },
        keepLogs: true,
        verbose: true,
        labelPrefix: "com.example.temp",
      },
    });
  });

  test("reads TEMP_AGENT_TIMEOUT and KEEP_TEMP_AGENT_LOGS env vars with CLI overrides", () => {
    const fromEnv = parseCliArgs(["./run.sh"], {
      TEMP_AGENT_TIMEOUT: "120",
      KEEP_TEMP_AGENT_LOGS: "1",
    });
    expect(fromEnv.kind).toBe("run");
    if (fromEnv.kind === "run") {
      expect(fromEnv.options.timeoutSeconds).toBe(120);
      expect(fromEnv.options.keepLogs).toBe(true);
    }

    const disabledTimeout = parseCliArgs(["--no-timeout", "./run.sh"], {
      TEMP_AGENT_TIMEOUT: "120",
    });
    expect(disabledTimeout.kind).toBe("run");
    if (disabledTimeout.kind === "run") {
      expect(disabledTimeout.options.timeoutSeconds).toBeNull();
    }

    const zeroTimeout = parseCliArgs(["-t", "0", "./run.sh"], {});
    expect(zeroTimeout.kind).toBe("run");
    if (zeroTimeout.kind === "run") {
      expect(zeroTimeout.options.timeoutSeconds).toBeNull();
    }
  });

  test("rejects missing target, unknown options, and invalid values with exit code 64", () => {
    const badInvocations: Array<[string[], Record<string, string | undefined>]> = [
      [[], {}],
      [["--"], {}],
      [["--unknown", "./run.sh"], {}],
      [["--timeout"], {}],
      [["--timeout", "-1", "./run.sh"], {}],
      [["--timeout", "abc", "./run.sh"], {}],
      [["./run.sh"], { TEMP_AGENT_TIMEOUT: "not-a-number" }],
      [["--env", "NO_EQUALS", "./run.sh"], {}],
      [["--env", "=NO_KEY", "./run.sh"], {}],
      [["--cwd", "", "./run.sh"], {}],
      [["--verbose=yes", "./run.sh"], {}],
    ];

    for (const [args, env] of badInvocations) {
      try {
        parseCliArgs(args, env);
        throw new Error(`Expected parseCliArgs(${JSON.stringify(args)}) to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchAgentError);
        expect((err as LaunchAgentError).exitCode).toBe(EXIT_CODES.USAGE);
      }
    }
  });

  test("runCli prints help and exits 0", async () => {
    let info = "";
    let errors = "";
    const code = await runCli(["--help"], {
      env: {},
      writeInfo: (text) => {
        info += text;
      },
      writeError: (text) => {
        errors += text;
      },
      installSignalHandlers: false,
    });

    expect(code).toBe(0);
    expect(info).toBe(HELP_TEXT);
    expect(errors).toBe("");
  });

  test("runCli returns exit code 64 and prints error on bad usage", async () => {
    let errors = "";
    const code = await runCli([], {
      env: {},
      writeError: (text) => {
        errors += text;
      },
      installSignalHandlers: false,
    });

    expect(code).toBe(EXIT_CODES.USAGE);
    expect(errors).toContain("Usage:");
  });
});
