import { readdirSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "./config.js";
import type { Mapping } from "./mapping.js";
import { parseSaveFileName } from "./slot.js";

/**
 * Scanned save file found under the Slot tree.
 */
export interface SlotScanEntry {
  kind: "slot";
  path: string;
  coreFolder: string;
  subfolder: string | undefined;
  fileName: string;
  stem: string;
  extension: string;
  size: number;
}

/**
 * Scanned save file found under a platform tree.
 */
export interface PlatformScanEntry {
  kind: "platform";
  path: string;
  platform: string;
  fileName: string;
  stem: string;
  extension: string;
  size: number;
}

/**
 * Result of scanning the Slot and platform trees.
 */
export interface TreeScanResult {
  slotFiles: SlotScanEntry[];
  platformFiles: PlatformScanEntry[];
  syncthingConflictFiles: string[];
  unexpectedSlotFiles: string[];
  warnings: string[];
  errors: string[];
}

/**
 * Checks whether a file or directory name should be ignored.
 *
 * @param name - File or directory name to check.
 * @returns `true` when the name is temporary or hidden.
 */
function isSkippedName(name: string): boolean {
  if (name.startsWith(".")) {
    return true;
  }
  if (name.startsWith("~")) {
    return true;
  }
  const lower = name.toLowerCase();
  return lower.endsWith(".partial") || lower.endsWith(".tmp");
}

/**
 * Checks whether a file is a recognized Syncthing conflict.
 *
 * @param fileName - File name to check.
 * @param mapping - Loaded platform and core mapping.
 * @returns `true` when the name is a save file conflict.
 */
function isRecognizedSyncConflict(fileName: string, mapping: Mapping): boolean {
  const markerIndex = fileName.indexOf(".sync-conflict-");
  if (markerIndex <= 0) {
    return false;
  }
  const prefix = fileName.slice(0, markerIndex);
  const lastDot = fileName.lastIndexOf(".");
  const extension = lastDot > markerIndex ? fileName.slice(lastDot) : "";
  return parseSaveFileName(`${prefix}${extension}`, mapping) !== undefined;
}

/**
 * Checks that a save file size is within policy limits.
 *
 * @param filePath - Path of the save file to check.
 * @param errors - Error list that receives policy failures.
 * @param maxSaveBytes - Maximum permitted save size in bytes.
 * @returns The file size, or `undefined` when the file is rejected.
 */
function checkSize(
  filePath: string,
  errors: string[],
  maxSaveBytes: number,
): number | undefined {
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`Cannot stat '${filePath}': ${message}`);
    return undefined;
  }
  if (size === 0) {
    errors.push(`Empty save file cannot be reconciled safely: ${filePath}`);
    return undefined;
  }
  if (size > maxSaveBytes) {
    errors.push(
      `Save file exceeds maxSaveBytes (${size} > ${maxSaveBytes}): ${filePath}`,
    );
    return undefined;
  }
  return size;
}

/**
 * Recursively scans the Slot tree for save files.
 *
 * @param root - Root directory of the Slot tree.
 * @param relativeParts - Current directory parts relative to root.
 * @param result - Scan result that receives found entries.
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @returns Nothing.
 */
function walkSlotDir(
  root: string,
  relativeParts: string[],
  result: TreeScanResult,
  config: ResolvedConfig,
  mapping: Mapping,
): void {
  if (relativeParts.length > 3) {
    return;
  }

  const currentDir = path.join(root, ...relativeParts);
  let entries: Dirent[];
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.errors.push(`Cannot read directory '${currentDir}': ${message}`);
    return;
  }

  for (const entry of entries) {
    if (isSkippedName(entry.name)) {
      continue;
    }

    const entryPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkSlotDir(root, [...relativeParts, entry.name], result, config, mapping);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }

    if (entry.name.includes(".sync-conflict-")) {
      if (isRecognizedSyncConflict(entry.name, mapping)) {
        result.syncthingConflictFiles.push(entryPath);
      }
      continue;
    }

    const parsed = parseSaveFileName(entry.name, mapping);
    if (parsed === undefined) {
      continue;
    }

    if (relativeParts.length !== 1 && relativeParts.length !== 2) {
      result.unexpectedSlotFiles.push(entryPath);
      continue;
    }

    const size = checkSize(entryPath, result.errors, config.policy.maxSaveBytes);
    if (size === undefined) {
      continue;
    }

    result.slotFiles.push({
      kind: "slot",
      path: entryPath,
      coreFolder: relativeParts[0] as string,
      subfolder: relativeParts.length === 2 ? relativeParts[1] : undefined,
      fileName: entry.name,
      stem: parsed.stem,
      extension: parsed.extension,
      size,
    });
  }
}

/**
 * Scans the Slot tree and every configured platform tree.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @returns The scan result with entries, warnings, and errors.
 */
export function scanTrees(config: ResolvedConfig, mapping: Mapping): TreeScanResult {
  const result: TreeScanResult = {
    slotFiles: [],
    platformFiles: [],
    syncthingConflictFiles: [],
    unexpectedSlotFiles: [],
    warnings: [],
    errors: [],
  };

  walkSlotDir(config.trees.slot.root, [], result, config, mapping);

  for (const [platform, tree] of Object.entries(config.trees.platforms)) {
    let entries: Dirent[];
    try {
      entries = readdirSync(tree.dir, { withFileTypes: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`Cannot read platform directory '${tree.dir}': ${message}`);
      continue;
    }

    for (const entry of entries) {
      if (isSkippedName(entry.name) || !entry.isFile()) {
        continue;
      }
      const entryPath = path.join(tree.dir, entry.name);

      if (entry.name.includes(".sync-conflict-")) {
        if (isRecognizedSyncConflict(entry.name, mapping)) {
          result.syncthingConflictFiles.push(entryPath);
        }
        continue;
      }

      const parsed = parseSaveFileName(entry.name, mapping);
      if (parsed === undefined) {
        continue;
      }

      const size = checkSize(entryPath, result.errors, config.policy.maxSaveBytes);
      if (size === undefined) {
        continue;
      }

      result.platformFiles.push({
        kind: "platform",
        path: entryPath,
        platform,
        fileName: entry.name,
        stem: parsed.stem,
        extension: parsed.extension,
        size,
      });
    }
  }

  return result;
}
