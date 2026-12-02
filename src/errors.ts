export const EXIT_CODES = {
  USAGE: 64,
  NO_INPUT: 66,
  NO_PERM: 77,
  TIMEOUT: 124,
  NOT_EXECUTABLE: 126,
  SIGINT: 130,
  SIGTERM: 143,
} as const;

export type LaunchAgentErrorCode =
  | "UNSUPPORTED_PLATFORM"
  | "ROOT_USER"
  | "INVALID_USAGE"
  | "TARGET_NOT_FOUND"
  | "TARGET_NOT_EXECUTABLE"
  | "INVALID_CWD"
  | "INVALID_PLIST_VALUE"
  | "LAUNCHCTL_FAILED"
  | "INVALID_EXIT_STATUS";

export class LaunchAgentError extends Error {
  readonly code: LaunchAgentErrorCode;
  readonly exitCode: number;

  constructor(
    code: LaunchAgentErrorCode,
    exitCode: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "LaunchAgentError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface SignalAbortReason {
  readonly signal: "SIGINT" | "SIGTERM";
  readonly exitCode: number;
}

export function isSignalAbortReason(value: unknown): value is SignalAbortReason {
  return (
    typeof value === "object" &&
    value !== null &&
    "signal" in value &&
    "exitCode" in value &&
    (value.signal === "SIGINT" || value.signal === "SIGTERM") &&
    typeof value.exitCode === "number"
  );
}
