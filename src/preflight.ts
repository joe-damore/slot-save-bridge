import { accessSync, constants, existsSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "./config.js";

/**
 * Error raised when required paths or guards are not ready.
 */
export class PreflightError extends Error {
  /**
   * Creates a preflight error.
   *
   * @param message - Human-readable error message.
   */
  constructor(message: string) {
    super(message);
    this.name = "PreflightError";
  }
}

/**
 * Checks that a path exists and is a readable directory.
 *
 * @param dirPath - Directory path to check.
 * @param label - Label used in error messages.
 * @throws When the path is not accessible or is not a directory.
 */
function checkDirectory(dirPath: string, label: string): void {
  let stats: Stats;
  try {
    stats = statSync(dirPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PreflightError(`${label} is not accessible: '${dirPath}' (${message})`);
  }
  if (!stats.isDirectory()) {
    throw new PreflightError(`${label} is not a directory: '${dirPath}'`);
  }
}

/**
 * Checks that a guard file exists.
 *
 * @param guardPath - Guard file path to check.
 * @param label - Label used in error messages.
 * @throws When the guard file is missing.
 */
function checkGuard(guardPath: string, label: string): void {
  if (!existsSync(guardPath)) {
    throw new PreflightError(`${label} is missing: '${guardPath}'`);
  }
}

/**
 * Checks that tree directories, guards, and state paths are usable.
 *
 * @param config - Resolved configuration to check.
 * @throws When a required directory, guard, or state path is not usable.
 */
export function preflight(config: ResolvedConfig): void {
  if (!existsSync(config.trees.slot.root)) {
    throw new PreflightError(`Slot root is missing: '${config.trees.slot.root}'`);
  }
  checkDirectory(config.trees.slot.root, "Slot root");
  for (const guard of config.trees.slot.guards) {
    checkGuard(guard, "Slot guard");
  }

  for (const [platform, tree] of Object.entries(config.trees.platforms)) {
    checkDirectory(tree.dir, `Platform '${platform}' directory`);
    for (const guard of tree.guards) {
      checkGuard(guard, `Platform '${platform}' guard`);
    }
  }

  try {
    accessSync(config.state.dir, constants.W_OK);
  } catch {
    checkDirectory(config.state.dir, "State directory");
    try {
      accessSync(config.state.dir, constants.W_OK);
    } catch {
      throw new PreflightError(`State directory is not writable: '${config.state.dir}'`);
    }
  }

  if (path.resolve(config.state.stagingDir) === path.resolve(config.trees.slot.root)) {
    throw new PreflightError("Staging directory must not equal slot root");
  }
}
