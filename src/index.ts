#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "@commander-js/extra-typings";
import { loadConfig, ConfigError, validateConfigWithMapping, type ResolvedConfig } from "./config.js";
import { acquireLock, LockError } from "./lock.js";
import { isLogFormat, isLogLevel, createLogger, type Logger } from "./logger.js";
import { loadMapping, MappingError, type Mapping } from "./mapping.js";
import { OverridesError } from "./overrides.js";
import { preflight, PreflightError } from "./preflight.js";
import { reconcileOnce } from "./reconcile.js";
import { emptyState, loadState, StateError } from "./state.js";

const program = new Command()
  .name("slots-save-bridge")
  .description("Reconcile Slot saves with platform-organized Syncthing save folders")
  .version("1.0.0")
  .option("--config <path>", "path to the config JSON file")
  .option("--mapping <path>", "path to the Slot mapping JSON file")
  .option("--log-level <level>", "log level: error, warn, info, debug", "info")
  .option("--log-format <format>", "log format: json or pretty", "json");

/**
 * Options shared by all CLI commands.
 */
interface CommonOptions {
  config: string | undefined;
  mapping: string | undefined;
  logLevel: string;
  logFormat: string;
}

/**
 * Options for commands that run reconciliation.
 */
interface RunCommandOptions extends CommonOptions {
  dryRun: boolean;
  bootstrap: boolean;
  resetState: boolean;
}

/**
 * Reports an error and selects a process exit code.
 *
 * @param error - Error value to report.
 * @returns The process exit code for the error category.
 */
function reportError(error: unknown): number {
  if (error instanceof StateError) {
    console.error(`error: ${error.message}`);
    return 3;
  }
  if (
    error instanceof ConfigError ||
    error instanceof MappingError ||
    error instanceof PreflightError ||
    error instanceof LockError ||
    error instanceof OverridesError
  ) {
    console.error(`error: ${error.message}`);
    return 2;
  }
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`error: ${message}`);
  return 1;
}

/**
 * Validates logging options and creates a logger.
 *
 * @param logLevel - Requested log level text.
 * @param logFormat - Requested log format text.
 * @returns A configured logger instance.
 * @throws When the level or format value is invalid.
 */
function makeLogger(logLevel: string, logFormat: string): Logger {
  if (!isLogLevel(logLevel)) {
    throw new ConfigError(`Invalid --log-level '${logLevel}'`);
  }
  if (!isLogFormat(logFormat)) {
    throw new ConfigError(`Invalid --log-format '${logFormat}'`);
  }
  return createLogger(logLevel, logFormat);
}

/**
 * Loads the configuration and mapping and checks consistency.
 *
 * @param options - Common CLI options with config and mapping paths.
 * @returns The resolved configuration and loaded mapping.
 * @throws When config loading, mapping loading, or validation fails.
 */
function loadValidatedConfig(options: CommonOptions): {
  config: ResolvedConfig;
  mapping: Mapping;
} {
  if (options.config === undefined) {
    throw new ConfigError("--config <path> is required");
  }
  const config = loadConfig(options.config);
  if (options.mapping !== undefined) {
    config.mappingFile = path.resolve(process.cwd(), options.mapping);
  }
  const mapping = loadMapping(config.mappingFile);
  validateConfigWithMapping(config, mapping);
  return { config, mapping };
}

/**
 * Runs one reconciliation command from the CLI.
 *
 * @param options - Command options for the reconciliation run.
 * @returns A process exit code for the run result.
 */
function runCommand(options: RunCommandOptions): number {
  if (options.config === undefined) {
    console.error("error: --config <path> is required");
    return 1;
  }

  let releaseLock: (() => void) | undefined;

  try {
    const logger = makeLogger(options.logLevel, options.logFormat);
    const { config, mapping } = loadValidatedConfig(options);

    mkdirSync(config.state.dir, { recursive: true });
    preflight(config);

    releaseLock = acquireLock(config.state.lockFile);

    let state;
    if (options.bootstrap) {
      if (existsSync(config.state.file)) {
        if (!options.resetState) {
          throw new ConfigError(
            `State file already exists: '${config.state.file}'. Use --reset-state to replace it.`,
          );
        }
        const backup = `${config.state.file}.bootstrap-backup-${new Date()
          .toISOString()
          .replace(/[:.]/g, "-")}`;
        copyFileSync(config.state.file, backup);
      }
      state = emptyState();
    } else {
      state = loadState(config.state.file);
    }

    const result = reconcileOnce({
      config,
      mapping,
      state,
      dryRun: options.dryRun,
      trigger: options.bootstrap ? "bootstrap" : "manual",
      log: logger,
    });

    console.log(JSON.stringify(result.summary, null, 2));
    if (result.summary.layoutFrozen) {
      return 2;
    }
    if (result.summary.counts.errors > 0 || result.summary.incompleteScan) {
      return 1;
    }
    return 0;
  } catch (error) {
    return reportError(error);
  } finally {
    releaseLock?.();
  }
}

/**
 * Runs the CLI validation command.
 *
 * @param options - Common CLI options with config and mapping paths.
 * @returns A process exit code for the validation result.
 */
function validateCommand(options: CommonOptions): number {
  try {
    const { config } = loadValidatedConfig(options);
    mkdirSync(config.state.dir, { recursive: true });
    preflight(config);
    console.log(
      JSON.stringify(
        {
          ok: true,
          config: config.configPath,
          mappingFile: config.mappingFile,
          stateFile: config.state.file,
          platforms: Object.keys(config.trees.platforms),
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    return reportError(error);
  }
}

/**
 * Counts files recursively under a directory.
 *
 * @param directory - Directory path to inspect.
 * @returns The number of files found.
 */
function countFiles(directory: string): number {
  if (!existsSync(directory)) {
    return 0;
  }
  let count = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      count += countFiles(path.join(directory, entry.name));
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}

/**
 * Runs the CLI status command.
 *
 * @param options - Common CLI options with config and mapping paths.
 * @returns A process exit code for the status result.
 */
function statusCommand(options: CommonOptions): number {
  try {
    const { config, mapping } = loadValidatedConfig(options);
    const state = loadState(config.state.file);
    const saves = Object.values(state.saves);
    const artifactCount = saves.reduce(
      (total, save) => total + Object.keys(save.artifacts).length,
      0,
    );
    console.log(
      JSON.stringify(
        {
          saves: saves.length,
          artifacts: artifactCount,
          pendingDeletions: Object.keys(state.pendingDeletions).length,
          lastRun: state.lastRun ?? null,
          staging: {
            conflicts: countFiles(path.join(config.state.stagingDir, "conflicts")),
            deleted: countFiles(path.join(config.state.stagingDir, "deleted")),
          },
          mappingPlatforms: Object.keys(mapping.platforms).length,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    return reportError(error);
  }
}

/**
 * Prints the shipped default mapping JSON to standard output.
 *
 * @returns A process exit code for the command result.
 */
function printDefaultMappingCommand(): number {
  try {
    const defaultPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "mapping.default.json",
    );
    const content = readFileSync(defaultPath, "utf8");
    process.stdout.write(content);
    return 0;
  } catch (error) {
    return reportError(error);
  }
}

/**
 * Builds common command options from global program options.
 *
 * @returns Common CLI options for a subcommand.
 */
function commonOptions(): CommonOptions {
  const globalOptions = program.opts();
  return {
    config: globalOptions.config,
    mapping: globalOptions.mapping,
    logLevel: globalOptions.logLevel ?? "info",
    logFormat: globalOptions.logFormat ?? "json",
  };
}

program
  .command("once")
  .description("Run one reconciliation and exit")
  .option("--dry-run", "show planned actions without writing anything")
  .action((options) => {
    process.exitCode = runCommand({
      ...commonOptions(),
      dryRun: options.dryRun === true,
      bootstrap: false,
      resetState: false,
    });
  });

program
  .command("bootstrap")
  .description("Create initial state from existing trees and exit")
  .option("--dry-run", "show planned actions without writing anything")
  .option("--reset-state", "back up and replace an existing state file")
  .action((options) => {
    process.exitCode = runCommand({
      ...commonOptions(),
      dryRun: options.dryRun === true,
      bootstrap: true,
      resetState: options.resetState === true,
    });
  });

program
  .command("validate")
  .description("Validate config, mapping, and tree paths")
  .action(() => {
    process.exitCode = validateCommand(commonOptions());
  });

program
  .command("status")
  .description("Print state and staging summary")
  .action(() => {
    process.exitCode = statusCommand(commonOptions());
  });

program
  .command("print-default-mapping")
  .description("Print the shipped default mapping JSON")
  .action(() => {
    process.exitCode = printDefaultMappingCommand();
  });

await program.parseAsync();
