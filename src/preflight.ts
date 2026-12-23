import { accessSync, constants, existsSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "./config.js";

export class PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreflightError";
  }
}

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

function checkGuard(guardPath: string, label: string): void {
  if (!existsSync(guardPath)) {
    throw new PreflightError(`${label} is missing: '${guardPath}'`);
  }
}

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
