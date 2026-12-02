export { EXIT_CODES, LaunchAgentError, isSignalAbortReason } from "./errors.ts";
export type { LaunchAgentErrorCode, SignalAbortReason } from "./errors.ts";

export { createSystemLaunchctl, LAUNCHCTL_PATH } from "./launchctl.ts";
export type { LaunchctlClient, LaunchctlCommandResult } from "./launchctl.ts";

export { buildLaunchAgentPlist, escapeXml, serializePlist } from "./plist.ts";
export type {
  LaunchAgentPlistSpec,
  LaunchAgentProcessType,
  LaunchAgentSessionType,
  PlistPrimitive,
  PlistValue,
} from "./plist.ts";

export {
  DEFAULT_LABEL_PREFIX,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_SECONDS,
  WRAPPER_SCRIPT,
  resolveExecutableTarget,
  runViaLaunchAgent,
} from "./runner.ts";
export type {
  OutputSink,
  RunViaLaunchAgentOptions,
  RunViaLaunchAgentResult,
} from "./runner.ts";

export { HELP_TEXT, parseCliArgs, runCli } from "./cli.ts";
export type { CliRunOptions, ParsedCli, RunCliDependencies } from "./cli.ts";
