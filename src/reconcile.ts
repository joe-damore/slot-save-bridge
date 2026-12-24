import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { attributeSlotEntry, attributionKey } from "./attribute.js";
import type { ResolvedConfig } from "./config.js";
import type { Mapping } from "./mapping.js";
import { loadOverrides } from "./overrides.js";
import { loadOrBuildRomIndex, romExtensionFor, type RomIndex } from "./rom-index.js";
import {
  scanTrees,
  type PlatformScanEntry,
  type SlotScanEntry,
  type TreeScanResult,
} from "./scan.js";
import {
  identifyPlatformFile,
  imposedCoreFor,
  normalizeName,
  platformCanonical,
  platformTargets,
  resolveCore,
  type CoreTarget,
} from "./slot.js";
import { saveState, type StateArtifact, type StateFile, type StateSave } from "./state.js";

/**
 * Counters for actions taken during one reconciliation run.
 */
export interface RunCounts {
  copied: number;
  repaired: number;
  conflicts: number;
  quarantined: number;
  deleted: number;
  skipped: number;
  unresolved: number;
  observedDeletions: number;
  errors: number;
}

/**
 * Summary of one reconciliation run.
 */
export interface RunSummary {
  trigger: string;
  startedAt: string;
  finishedAt: string;
  counts: RunCounts;
  unresolved: string[];
  warnings: string[];
  layoutFrozen: boolean;
  incompleteScan: boolean;
}

/**
 * Inputs and optional controls for one reconciliation run.
 */
export interface ReconcileOptions {
  config: ResolvedConfig;
  mapping: Mapping;
  state: StateFile;
  romIndex?: RomIndex;
  overrides?: Map<string, string>;
  dryRun?: boolean;
  now?: Date;
  trigger?: string;
  log?: (entry: Record<string, unknown>) => void;
  beforeWriteCheck?: (targetPath: string) => void;
}

/**
 * Reconciliation result with its summary and state snapshot.
 */
export interface ReconcileResult {
  summary: RunSummary;
  state: StateFile;
}

/**
 * Collected files and metadata for one logical save.
 */
interface LogicalSave {
  key: string;
  platform: string;
  stem: string;
  variant: string;
  platformFiles: Map<string, PlatformScanEntry[]>;
  slotFiles: Map<string, Map<string, SlotScanEntry[]>>;
}

/**
 * Quarantine manifest record for one moved file.
 */
interface ManifestEntry {
  kind: "conflicts" | "deleted";
  action: string;
  platform: string;
  stem: string;
  side: string;
  core: string | undefined;
  sourcePath: string;
  storedPath: string | undefined;
  hash: string;
}

/**
 * Builds a normalized key for one logical save.
 *
 * @param platform - Platform name for the save.
 * @param stem - Save file stem without the extension.
 * @param variant - Platform variant name.
 * @returns The normalized logical save key.
 */
function saveKey(platform: string, stem: string, variant: string): string {
  return `${platform}|${normalizeName(stem)}|${variant}`;
}

/**
 * Converts a default variant name to an omitted argument value.
 *
 * @param variant - Variant name to convert.
 * @returns The variant name, or `undefined` for the default variant.
 */
function variantArg(variant: string): string | undefined {
  return variant === "default" ? undefined : variant;
}

/**
 * Replaces unsafe path characters in one path segment.
 *
 * @param value - Raw path segment text.
 * @returns A safe path segment.
 */
function safePathPart(value: string): string {
  return value.replace(/[\\/]/g, "_").replace(/^\.+$/, "_") || "_";
}

/**
 * Computes a SHA-256 hash for a byte buffer.
 *
 * @param data - Bytes to hash.
 * @returns The lowercase hexadecimal hash.
 */
function hashBytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Reads and hashes a file from disk.
 *
 * @param filePath - File path to read.
 * @returns The lowercase hexadecimal hash.
 * @throws When the file cannot be read.
 */
function hashFileFresh(filePath: string): string {
  return hashBytes(readFileSync(filePath));
}

/**
 * Builds the canonical Slot path for one target and role.
 *
 * @param slotRoot - Root directory of the Slot tree.
 * @param target - Target core details.
 * @param stem - Save file stem without the extension.
 * @param role - Artifact role such as main or companion.
 * @returns The full Slot save path.
 */
function slotPathFor(
  slotRoot: string,
  target: CoreTarget,
  stem: string,
  role: string,
): string {
  const directory = target.subdir === undefined
    ? path.join(slotRoot, target.core)
    : path.join(slotRoot, target.core, target.subdir);
  const extension = role === "main"
    ? target.saveExtension
    : (target.companions.find((companion) => companion.toLowerCase() === role.toLowerCase()) ?? role);
  return path.join(directory, `${stem}.${extension}`);
}

/**
 * Builds the canonical platform path for one role.
 *
 * @param platformDir - Directory of the platform tree.
 * @param canonical - Canonical save settings for the platform.
 * @param stem - Save file stem without the extension.
 * @param role - Artifact role such as main or companion.
 * @returns The full platform save path.
 */
function platformPathFor(
  platformDir: string,
  canonical: { main: string; companions?: string[] | undefined },
  stem: string,
  role: string,
): string {
  const extension = role === "main"
    ? canonical.main
    : (canonical.companions?.find((companion) => companion.toLowerCase() === role.toLowerCase()) ?? role);
  return path.join(platformDir, `${stem}.${extension}`);
}

/**
 * Resolves the artifact role for a core target and extension.
 *
 * @param target - Target core details.
 * @param extension - Save file extension to classify.
 * @returns The role name, or `undefined` if the extension is unknown.
 */
function slotRoleForTarget(target: CoreTarget, extension: string): string | undefined {
  const lower = extension.toLowerCase();
  if (lower === target.saveExtension.toLowerCase()) {
    return "main";
  }
  if (target.companions.some((companion) => companion.toLowerCase() === lower)) {
    return lower;
  }
  return undefined;
}

/**
 * Checks whether a core target supports an artifact role.
 *
 * @param target - Target core details.
 * @param role - Artifact role to check.
 * @returns `true` when the target supports the role.
 */
function targetSupportsRole(target: CoreTarget, role: string): boolean {
  if (role === "main") {
    return true;
  }
  return target.companions.some((companion) => companion.toLowerCase() === role.toLowerCase());
}

/**
 * Writes a file atomically through a temporary file.
 *
 * @param filePath - Destination file path.
 * @param data - Bytes to write.
 * @throws When the temporary file or destination cannot be written.
 */
function atomicWriteFile(filePath: string, data: Buffer): void {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.bridge-tmp-${randomBytes(6).toString("hex")}`,
  );
  const fd = openSync(tempPath, "wx");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, filePath);
  try {
    const dirFd = openSync(directory, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is not supported everywhere.
  }
}

/**
 * Reconciles Slot and platform save trees once.
 *
 * @param options - Configuration, state, and controls for the run.
 * @returns The run summary and resulting state.
 * @throws When override loading fails or an unexpected error escapes.
 */
export function reconcileOnce(options: ReconcileOptions): ReconcileResult {
  const { config, mapping, state } = options;
  const dryRun = options.dryRun === true;
  const nowDate = options.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const trigger = options.trigger ?? "manual";
  const log = options.log ?? (() => undefined);
  const overrides = options.overrides ?? loadOverrides(config.state.overridesFile);
  const beforeWriteCheck = options.beforeWriteCheck;

  const counts: RunCounts = {
    copied: 0,
    repaired: 0,
    conflicts: 0,
    quarantined: 0,
    deleted: 0,
    skipped: 0,
    unresolved: 0,
    observedDeletions: 0,
    errors: 0,
  };
  const unresolvedList: string[] = [];

  const scan = scanTrees(config, mapping);
  const warnings = [...scan.warnings];
  for (const warning of warnings) {
    log({ level: "warn", event: "scan_warning", message: warning });
  }

  if (scan.errors.length > 0) {
    counts.errors += 1;
    for (const error of scan.errors) {
      warnings.push(error);
      log({ level: "error", event: "scan_incomplete", message: error });
    }
    log({ level: "error", event: "scan_incomplete", message: "Run aborted without changes; incomplete scans cannot be reconciled safely" });
    return {
      summary: {
        trigger,
        startedAt: nowIso,
        finishedAt: new Date().toISOString(),
        counts,
        unresolved: [],
        warnings,
        layoutFrozen: false,
        incompleteScan: true,
      },
      state,
    };
  }

  const layoutCheck = detectLayoutFreeze(config, mapping, state, scan);
  if (layoutCheck.frozen) {
    counts.errors += 1;
    for (const reason of layoutCheck.reasons) {
      warnings.push(reason);
      log({ level: "error", event: "layout_change_freeze", message: reason });
    }
    log({ level: "error", event: "layout_change_freeze", message: "Run aborted without changes; migrate layout and bootstrap state" });
    return {
      summary: {
        trigger,
        startedAt: nowIso,
        finishedAt: new Date().toISOString(),
        counts,
        unresolved: [],
        warnings,
        layoutFrozen: true,
        incompleteScan: false,
      },
      state,
    };
  }

  const romIndex = options.romIndex ?? loadOrBuildRomIndex(config, mapping, { writeCache: !dryRun });

  const observedHashes = new Map<string, string>();
  const hashFailures: string[] = [];
  for (const entry of [...scan.slotFiles, ...scan.platformFiles]) {
    try {
      observedHashes.set(entry.path, hashFileFresh(entry.path));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      hashFailures.push(`Cannot hash '${entry.path}': ${message}`);
    }
  }
  if (hashFailures.length > 0) {
    counts.errors += 1;
    for (const failure of hashFailures) {
      warnings.push(failure);
      log({ level: "error", event: "scan_incomplete", message: failure });
    }
    log({ level: "error", event: "scan_incomplete", message: "Run aborted without changes; scanned files could not be read" });
    return {
      summary: {
        trigger,
        startedAt: nowIso,
        finishedAt: new Date().toISOString(),
        counts,
        unresolved: [],
        warnings,
        layoutFrozen: false,
        incompleteScan: true,
      },
      state,
    };
  }

  const rawSlotStems = new Map<string, Set<string>>();
  for (const entry of scan.slotFiles) {
    const resolved = resolveCore(mapping, entry.coreFolder);
    if (resolved === undefined) {
      continue;
    }
    const stemSet = rawSlotStems.get(resolved) ?? new Set<string>();
    stemSet.add(normalizeName(entry.stem));
    rawSlotStems.set(resolved, stemSet);
  }

  const timestamp = nowIso.replace(/[:.]/g, "-");
  const manifestEntries: ManifestEntry[] = [];
  const quarantinedSources = new Set<string>();
  let stateDirty = false;

  /**
   * Copies a file to staging and records it in the manifest.
   *
   * @param kind - Staging kind for the file copy.
   * @param sourcePath - Source file path to copy.
   * @param meta - Metadata attached to the manifest record.
   * @returns The staging path, or `undefined` in dry-run mode.
   * @throws When the copy or hash verification fails.
   */
  const quarantineFile = (
    kind: "conflicts" | "deleted",
    sourcePath: string,
    meta: {
      action: string;
      platform: string;
      stem: string;
      side: string;
      core?: string | undefined;
    },
  ): string | undefined => {
    if (dryRun) {
      counts.quarantined += 1;
      log({
        level: "info",
        event: "quarantine_planned",
        kind,
        sourcePath,
        platform: meta.platform,
        stem: meta.stem,
      });
      return undefined;
    }

    const data = readFileSync(sourcePath);
    const hash = hashBytes(data);
    const stemPart = safePathPart(meta.stem);
    const corePart = meta.core === undefined ? meta.side : `${meta.side}-${safePathPart(meta.core)}`;
    const fileName = `${corePart}-${safePathPart(path.basename(sourcePath))}`;
    let relative = path.join(timestamp, safePathPart(meta.platform), stemPart, fileName);
    let destination = path.join(config.state.stagingDir, kind, relative);
    let suffix = 1;
    while (existsSync(destination)) {
      relative = path.join(
        timestamp,
        safePathPart(meta.platform),
        stemPart,
        `${fileName}.${suffix}`,
      );
      destination = path.join(config.state.stagingDir, kind, relative);
      suffix += 1;
    }

    atomicWriteFile(destination, data);
    const storedHash = hashFileFresh(destination);
    if (storedHash !== hash) {
      throw new Error(`Quarantine hash verification failed for '${destination}'`);
    }

    manifestEntries.push({
      kind,
      action: meta.action,
      platform: meta.platform,
      stem: meta.stem,
      side: meta.side,
      core: meta.core,
      sourcePath,
      storedPath: path.relative(config.state.dir, destination),
      hash,
    });
    quarantinedSources.add(sourcePath);
    counts.quarantined += 1;
    log({
      level: "info",
      event: "quarantined",
      kind,
      sourcePath,
      storedPath: destination,
      hash,
    });
    return destination;
  };

  /**
   * Copies a file to staging only once per run.
   *
   * @param kind - Staging kind for the file copy.
   * @param sourcePath - Source file path to copy.
   * @param meta - Metadata attached to the manifest record.
   * @returns The staging path, or `undefined` if already handled.
   * @throws When the copy or hash verification fails.
   */
  const quarantineOnce = (
    kind: "conflicts" | "deleted",
    sourcePath: string,
    meta: {
      action: string;
      platform: string;
      stem: string;
      side: string;
      core?: string | undefined;
    },
  ): string | undefined => {
    if (quarantinedSources.has(sourcePath)) {
      return undefined;
    }
    quarantinedSources.add(sourcePath);
    return quarantineFile(kind, sourcePath, meta);
  };

  /**
   * Removes a file unless the run is a dry run.
   *
   * @param filePath - File path to remove.
   * @returns Nothing.
   * @throws When the file cannot be removed.
   */
  const unlinkFile = (filePath: string): void => {
    if (dryRun) {
      return;
    }
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  };

  /**
   * Writes one target file after a freshness check.
   *
   * @param targetPath - Destination file path.
   * @param data - Bytes to write.
   * @param expectedHash - Hash expected after the write.
   * @param isRepair - Whether the write repairs a missing copy.
   * @returns `true` on success, or `false` if the target changed.
   * @throws When the write or verification fails.
   */
  const writeTargetFile = (
    targetPath: string,
    data: Buffer,
    expectedHash: string,
    isRepair: boolean,
  ): boolean => {
    if (dryRun) {
      if (isRepair) {
        counts.repaired += 1;
      } else {
        counts.copied += 1;
      }
      log({ level: "info", event: "write_planned", path: targetPath, hash: expectedHash });
      return true;
    }

    const currentExists = existsSync(targetPath);
    const scannedHash = observedHashes.get(targetPath);
    if (currentExists) {
      const currentHash = hashFileFresh(targetPath);
      if (scannedHash === undefined || scannedHash !== currentHash) {
        log({ level: "warn", event: "target_changed_during_run", path: targetPath });
        counts.skipped += 1;
        return false;
      }
    } else if (scannedHash !== undefined) {
      log({ level: "warn", event: "target_changed_during_run", path: targetPath });
      counts.skipped += 1;
      return false;
    }

    atomicWriteFile(targetPath, data);
    const writtenHash = hashFileFresh(targetPath);
    if (writtenHash !== expectedHash) {
      throw new Error(`Write verification failed for '${targetPath}'`);
    }
    observedHashes.set(targetPath, expectedHash);
    if (isRepair) {
      counts.repaired += 1;
    } else {
      counts.copied += 1;
    }
    log({ level: "info", event: "wrote", path: targetPath, hash: expectedHash });
    return true;
  };

  /**
   * Ensures that a target file has the winner contents.
   *
   * @param targetPath - Destination file path.
   * @param winnerHash - Hash of the winner contents.
   * @param winnerBytes - Bytes of the winner contents.
   * @param isRepair - Whether the write repairs a missing copy.
   * @returns `true` on success, or `false` if the target changed.
   * @throws When the write or verification fails.
   */
  const ensureFile = (
    targetPath: string,
    winnerHash: string,
    winnerBytes: Buffer,
    isRepair: boolean,
  ): boolean => {
    if (existsSync(targetPath)) {
      let currentHash: string;
      try {
        currentHash = hashFileFresh(targetPath);
      } catch {
        currentHash = "";
      }
      if (currentHash === winnerHash) {
        return true;
      }
    }
    return writeTargetFile(targetPath, winnerBytes, winnerHash, isRepair);
  };

  const saves = new Map<string, LogicalSave>();
  const pendingAttributions = new Map<string, string>();
  /**
   * Gets or creates a logical save entry.
   *
   * @param platform - Platform name for the save.
   * @param stem - Save file stem without the extension.
   * @param variant - Platform variant name.
   * @returns The existing or newly created save entry.
   */
  const getSave = (platform: string, stem: string, variant: string): LogicalSave => {
    const key = saveKey(platform, stem, variant);
    const existing = saves.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created: LogicalSave = {
      key,
      platform,
      stem,
      variant,
      platformFiles: new Map(),
      slotFiles: new Map(),
    };
    saves.set(key, created);
    return created;
  };

  for (const entry of scan.platformFiles) {
    const platform = mapping.platforms[entry.platform];
    if (platform === undefined) {
      warnings.push(`Ignoring file for unmapped platform '${entry.platform}': ${entry.path}`);
      continue;
    }
    const identity = identifyPlatformIdentity(mapping, entry);
    if (identity === undefined) {
      warnings.push(`Ignoring unrecognized platform save: ${entry.path}`);
      continue;
    }
    const save = getSave(entry.platform, entry.stem, identity.variant);
    const list = save.platformFiles.get(identity.role) ?? [];
    list.push(entry);
    save.platformFiles.set(identity.role, list);
  }

  for (const entry of scan.slotFiles) {
    const attribution = attributeSlotEntry(
      entry,
      mapping,
      romIndex,
      overrides,
      state.attribution,
    );
    if (attribution === undefined) {
      unresolvedList.push(`${entry.coreFolder}/${entry.fileName}`);
      counts.unresolved += 1;
      log({
        level: "warn",
        event: "unresolved",
        core: entry.coreFolder,
        file: entry.fileName,
        stem: entry.stem,
      });
      continue;
    }

    const targets = platformTargets(
      mapping,
      attribution.platform,
      variantArg(attribution.variant),
    );
    const target = targets?.find((candidate) => candidate.core === attribution.resolvedCore);
    if (target === undefined) {
      warnings.push(
        `Ignoring slot save whose core is not a target: ${entry.path}`,
      );
      counts.skipped += 1;
      continue;
    }

    const role = slotRoleForTarget(target, entry.extension);
    if (role === undefined) {
      warnings.push(`Ignoring slot save with unrecognized role: ${entry.path}`);
      counts.skipped += 1;
      continue;
    }

    if (attribution.source === "rom" || attribution.source === "override") {
      const key = attributionKey(attribution.resolvedCore, entry.stem);
      if (state.attribution[key] !== attribution.platform) {
        pendingAttributions.set(key, attribution.platform);
      }
    }

    const save = getSave(attribution.platform, entry.stem, attribution.variant);
    const byRole = save.slotFiles.get(target.core) ?? new Map<string, SlotScanEntry[]>();
    const entries = byRole.get(role) ?? [];
    entries.push(entry);
    byRole.set(role, entries);
    save.slotFiles.set(target.core, byRole);
  }

  for (const [key, stateSave] of Object.entries(state.saves)) {
    if (!saves.has(key)) {
      const save = getSave(stateSave.platform, stateSave.stem, stateSave.variant);
      void save;
    }
  }

  /**
   * Returns the saved state for a logical save.
   *
   * @param save - Logical save to inspect.
   * @returns The saved state, or `undefined` if none exists.
   */
  const getStateSave = (save: LogicalSave): StateSave | undefined => state.saves[save.key];
  /**
   * Gets or creates the saved state for a logical save.
   *
   * @param save - Logical save to update.
   * @returns The existing or newly created state entry.
   */
  const ensureStateSave = (save: LogicalSave): StateSave => {
    const existing = state.saves[save.key];
    if (existing !== undefined) {
      return existing;
    }
    const created: StateSave = {
      platform: save.platform,
      stem: save.stem,
      variant: save.variant,
      artifacts: {},
    };
    state.saves[save.key] = created;
    return created;
  };
  /**
   * Stores state for one artifact role.
   *
   * @param save - Logical save to update.
   * @param role - Artifact role name.
   * @param hash - Hash of the reconciled content.
   * @param platformPresent - Whether the platform copy exists.
   * @param slotTargets - Core names that hold Slot copies.
   * @returns Nothing.
   */
  const setArtifactState = (
    save: LogicalSave,
    role: string,
    hash: string,
    platformPresent: boolean,
    slotTargets: string[],
  ): void => {
    const stateSave = ensureStateSave(save);
    const artifact: StateArtifact = {
      hash,
      platformPresent,
      slotPresent: slotTargets.length > 0,
      slotTargets,
    };
    stateSave.artifacts[role] = artifact;
    stateDirty = true;
  };
  /**
   * Removes state for one artifact role.
   *
   * @param save - Logical save to update.
   * @param role - Artifact role to remove.
   * @returns Nothing.
   */
  const removeArtifactState = (save: LogicalSave, role: string): void => {
    const stateSave = state.saves[save.key];
    if (stateSave === undefined) {
      return;
    }
    delete stateSave.artifacts[role];
    if (Object.keys(stateSave.artifacts).length === 0) {
      delete state.saves[save.key];
    }
    stateDirty = true;
  };

  /**
   * Lists the active core targets for a logical save.
   *
   * @param save - Logical save to inspect.
   * @returns Core targets after imposed-core filtering.
   */
  const activeTargetsFor = (save: LogicalSave): CoreTarget[] => {
    const base = platformTargets(mapping, save.platform, variantArg(save.variant)) ?? [];
    if (base.length === 0) {
      return [];
    }
    const romExtension = romExtensionFor(romIndex, save.platform, save.stem);
    const imposed = imposedCoreFor(mapping, save.platform, romExtension);
    if (imposed !== undefined) {
      return base.filter((target) => target.core === imposed);
    }
    return base;
  };

  /**
   * Lists every artifact role known for a logical save.
   *
   * @param save - Logical save to inspect.
   * @returns Role names found in files, mapping, and state.
   */
  const rolesForSave = (save: LogicalSave): Set<string> => {
    const roles = new Set<string>(["main"]);
    const canonical = platformCanonical(mapping, save.platform, variantArg(save.variant));
    for (const role of canonical?.companions ?? []) {
      roles.add(role);
    }
    for (const role of save.platformFiles.keys()) {
      roles.add(role);
    }
    for (const byRole of save.slotFiles.values()) {
      for (const role of byRole.keys()) {
        roles.add(role);
      }
    }
    for (const role of Object.keys(getStateSave(save)?.artifacts ?? {})) {
      roles.add(role);
    }
    return roles;
  };

  /**
   * Builds a normalized key for a physical path.
   *
   * @param filePath - File path to normalize.
   * @returns A resolved, NFC-normalized, lowercase path key.
   */
  const physicalPathKey = (filePath: string): string =>
    path.resolve(filePath).normalize("NFC").toLowerCase();

  /**
   * Finds physical targets claimed by more than one logical save.
   *
   * @returns Actionable collision messages, or an empty array.
   */
  const detectTargetCollisions = (): string[] => {
    const owners = new Map<string, { path: string; refs: string[] }>();

    /**
     * Records one owner for a physical target path.
     *
     * @param filePath - Physical target path.
     * @param ref - Description of the logical save and role.
     * @returns Nothing.
     */
    const add = (filePath: string, ref: string): void => {
      const key = physicalPathKey(filePath);
      const existing = owners.get(key);
      if (existing === undefined) {
        owners.set(key, { path: filePath, refs: [ref] });
      } else if (!existing.refs.includes(ref)) {
        existing.refs.push(ref);
      }
    };
    for (const save of saves.values()) {
      const targets = activeTargetsFor(save);
      const roles = rolesForSave(save);
      const platformTree = config.trees.platforms[save.platform];
      const canonical = platformCanonical(mapping, save.platform, variantArg(save.variant));
      for (const role of roles) {
        for (const target of targets) {
          if (!targetSupportsRole(target, role)) {
            continue;
          }
          add(
            slotPathFor(config.trees.slot.root, target, save.stem, role),
            `${save.key} role '${role}' core '${target.core}'`,
          );
        }
        if (platformTree !== undefined && canonical !== undefined) {
          const platformSupportsRole =
            role === "main" ||
            (canonical.companions ?? []).some(
              (companion) => companion.toLowerCase() === role.toLowerCase(),
            );
          if (platformSupportsRole) {
            add(
              platformPathFor(platformTree.dir, canonical, save.stem, role),
              `${save.key} role '${role}' platform '${save.platform}'`,
            );
          }
        }
      }
    }
    const reasons: string[] = [];
    for (const { path: filePath, refs } of owners.values()) {
      if (refs.length > 1) {
        reasons.push(
          `Multiple logical saves resolve to the same physical target '${filePath}': ${refs.join(", ")}`,
        );
      }
    }
    return reasons;
  };

  const collisionReasons = detectTargetCollisions();
  if (collisionReasons.length > 0) {
    counts.errors += 1;
    for (const reason of collisionReasons) {
      warnings.push(reason);
      log({ level: "error", event: "target_collision_freeze", message: reason });
    }
    log({ level: "error", event: "target_collision_freeze", message: "Run aborted without changes; separate the conflicting Slot target paths in the mapping" });
    return {
      summary: {
        trigger,
        startedAt: nowIso,
        finishedAt: new Date().toISOString(),
        counts,
        unresolved: unresolvedList,
        warnings,
        layoutFrozen: true,
        incompleteScan: false,
      },
      state,
    };
  }

  for (const [key, platform] of pendingAttributions) {
    if (state.attribution[key] !== platform) {
      state.attribution[key] = platform;
      stateDirty = true;
    }
  }

  /**
   * Quarantines recognized Syncthing conflict files.
   *
   * @returns Nothing.
   * @throws When a conflict file cannot be copied or removed.
   */
  const processSyncthingConflicts = (): void => {
    if (!config.policy.quarantineSyncthingConflicts) {
      return;
    }
    for (const conflictPath of scan.syncthingConflictFiles) {
      if (!existsSync(conflictPath)) {
        continue;
      }
      /**
       * Builds a safe relative path for a conflict file.
       *
       * @param base - Directory that contains the conflict file.
       * @returns A safe relative path using sanitized parts.
       */
      const safeRelative = (base: string): string =>
        path
          .relative(base, conflictPath)
          .split(path.sep)
          .map(safePathPart)
          .join(path.sep);
      const slotRelative = path.relative(config.trees.slot.root, conflictPath);
      let treeRelative: string;
      if (
        slotRelative !== "" &&
        !slotRelative.startsWith("..") &&
        !path.isAbsolute(slotRelative)
      ) {
        treeRelative = path.join("slot", safeRelative(config.trees.slot.root));
      } else {
        const matchedPlatform = Object.entries(config.trees.platforms).find(([, tree]) => {
          const relative = path.relative(tree.dir, conflictPath);
          return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
        });
        treeRelative = matchedPlatform === undefined
          ? path.join("other", safePathPart(path.basename(conflictPath)))
          : path.join(
              "platforms",
              safePathPart(matchedPlatform[0]),
              safeRelative(matchedPlatform[1].dir),
            );
      }
      const destination = path.join(
        config.state.stagingDir,
        "conflicts",
        `syncthing-${timestamp}`,
        treeRelative,
      );
      if (dryRun) {
        counts.quarantined += 1;
        log({ level: "info", event: "syncthing_conflict_planned", sourcePath: conflictPath });
        continue;
      }

      const data = readFileSync(conflictPath);
      atomicWriteFile(destination, data);
      const sourceHash = hashBytes(data);
      if (hashFileFresh(destination) !== sourceHash) {
        throw new Error(`Quarantine hash verification failed for '${destination}'`);
      }
      manifestEntries.push({
        kind: "conflicts",
        action: "syncthing-conflict",
        platform: "syncthing",
        stem: path.basename(conflictPath),
        side: "syncthing",
        core: undefined,
        sourcePath: conflictPath,
        storedPath: path.relative(config.state.dir, destination),
        hash: sourceHash,
      });
      counts.quarantined += 1;
      unlinkSync(conflictPath);
      log({
        level: "info",
        event: "syncthing_conflict_quarantined",
        sourcePath: conflictPath,
        storedPath: destination,
      });
    }
  };

  for (const save of saves.values()) {
    try {
    const platformTree = config.trees.platforms[save.platform];
    const canonical = platformCanonical(mapping, save.platform, variantArg(save.variant));
    if (platformTree === undefined || canonical === undefined) {
      warnings.push(`Skipping save for unconfigured platform '${save.platform}': ${save.key}`);
      counts.skipped += 1;
      continue;
    }

    const targets = activeTargetsFor(save);
    const stateSave = getStateSave(save);
    const prevMain = stateSave?.artifacts["main"];

    const baseTargets = platformTargets(mapping, save.platform, variantArg(save.variant)) ?? [];
    for (const target of baseTargets) {
      const key = attributionKey(target.core, save.stem);
      if (state.attribution[key] !== save.platform) {
        state.attribution[key] = save.platform;
        stateDirty = true;
      }
    }

    /**
     * Lists and sorts platform files for one role.
     *
     * @param role - Artifact role to select.
     * @returns Sorted platform scan entries for the role.
     */
    const platformCandidates = (role: string): PlatformScanEntry[] =>
      [...(save.platformFiles.get(role) ?? [])].sort((a, b) => a.path.localeCompare(b.path));
    /**
     * Returns the canonical platform path for one role.
     *
     * @param role - Artifact role to locate.
     * @returns The canonical platform path for the role.
     */
    const canonicalPathFor = (role: string): string =>
      platformPathFor(platformTree.dir, canonical, save.stem, role);
    /**
     * Selects the primary platform file for one role.
     *
     * @param role - Artifact role to select.
     * @returns The chosen entry, its hash, duplicates, and path.
     * @throws When the selected platform file cannot be read.
     */
    const choosePlatform = (
      role: string,
    ): {
      entry: PlatformScanEntry | undefined;
      hash: string | undefined;
      duplicates: PlatformScanEntry[];
      canonicalPath: string;
    } => {
      const canonicalPath = canonicalPathFor(role);
      const entries = platformCandidates(role);
      if (entries.length === 0) {
        return { entry: undefined, hash: undefined, duplicates: [], canonicalPath };
      }
      const fallback = entries[0];
      if (fallback === undefined) {
        return { entry: undefined, hash: undefined, duplicates: [], canonicalPath };
      }
      const chosen = entries.find((entry) => entry.path === canonicalPath) ?? fallback;
      const hash = hashFileFresh(chosen.path);
      return {
        entry: chosen,
        hash,
        duplicates: entries.filter((entry) => entry.path !== chosen.path),
        canonicalPath,
      };
    };

    // Deletion detection for the main artifact (applies to the whole save).
    let deletionDetectedBy: string | undefined;
    if (prevMain !== undefined) {
      const mainPlatform = choosePlatform("main");
      const slotMainEntries = new Map<string, SlotScanEntry[]>();
      for (const target of targets) {
        slotMainEntries.set(
          target.core,
          save.slotFiles.get(target.core)?.get("main") ?? [],
        );
      }
      const presentSlotEntries = [...slotMainEntries.values()].flat();
      const anySlotPresent = presentSlotEntries.length > 0;
      const slotChanged = presentSlotEntries.some(
        (entry) => hashFileFresh(entry.path) !== prevMain.hash,
      );
      const rawUnresolvedSlotExists = targets.some(
        (target) =>
          (slotMainEntries.get(target.core)?.length ?? 0) === 0 &&
          rawSlotStems.get(target.core)?.has(normalizeName(save.stem)) === true,
      );

      if (!mainPlatform.entry && prevMain.platformPresent) {
        if (!(anySlotPresent && slotChanged) && !rawUnresolvedSlotExists) {
          deletionDetectedBy = "platform-absent";
        }
      } else if (mainPlatform.entry && mainPlatform.hash === prevMain.hash) {
        const activeCores = new Set(targets.map((target) => target.core));
        const disappeared = prevMain.slotTargets.filter((core) => {
          if (!activeCores.has(core) || (slotMainEntries.get(core)?.length ?? 0) > 0) {
            return false;
          }
          return rawSlotStems.get(core)?.has(normalizeName(save.stem)) !== true;
        });
        if (disappeared.length > 0 && !slotChanged) {
          deletionDetectedBy = `slot-target-absent:${disappeared[0]}`;
        }
      }
    }

    if (deletionDetectedBy !== undefined) {
      if (!config.policy.enableDeletions) {
        counts.observedDeletions += 1;
        log({
          level: "warn",
          event: "observed_deletion",
          key: save.key,
          detectedBy: deletionDetectedBy,
        });
        continue;
      }

      const pending = state.pendingDeletions[save.key];
      if (pending === undefined) {
        if (!dryRun) {
          state.pendingDeletions[save.key] = {
            firstSeen: nowIso,
            detectedBy: deletionDetectedBy,
          };
          stateDirty = true;
        }
        log({
          level: "info",
          event: "deletion_pending",
          key: save.key,
          detectedBy: deletionDetectedBy,
        });
        continue;
      }

      const elapsedMs = nowDate.getTime() - Date.parse(pending.firstSeen);
      if (elapsedMs < config.policy.deletionGraceSeconds * 1000) {
        log({ level: "info", event: "deletion_waiting", key: save.key });
        continue;
      }

      const filesToDelete = new Set<string>();
      for (const entries of save.platformFiles.values()) {
        for (const entry of entries) {
          filesToDelete.add(entry.path);
        }
      }
      for (const byRole of save.slotFiles.values()) {
        for (const entries of byRole.values()) {
          for (const entry of entries) {
            filesToDelete.add(entry.path);
          }
        }
      }

      for (const filePath of filesToDelete) {
        if (!existsSync(filePath)) {
          continue;
        }
        const isSlot = filePath.startsWith(config.trees.slot.root + path.sep);
        quarantineFile("deleted", filePath, {
          action: "deleted-save",
          platform: save.platform,
          stem: save.stem,
          side: isSlot ? "slot" : "platform",
          core: isSlot
            ? path.relative(config.trees.slot.root, filePath).split(path.sep)[0]
            : undefined,
        });
        unlinkFile(filePath);
        counts.deleted += 1;
        observedHashes.delete(filePath);
      }

      delete state.saves[save.key];
      delete state.pendingDeletions[save.key];
      stateDirty = true;
      log({ level: "info", event: "deleted_save", key: save.key });
      continue;
    }

    if (state.pendingDeletions[save.key] !== undefined) {
      delete state.pendingDeletions[save.key];
      stateDirty = true;
      log({ level: "info", event: "deletion_cancelled", key: save.key });
    }

    const roles = new Set<string>(["main", ...(canonical.companions ?? [])]);
    for (const role of save.platformFiles.keys()) {
      roles.add(role);
    }
    for (const byRole of save.slotFiles.values()) {
      for (const role of byRole.keys()) {
        roles.add(role);
      }
    }
    for (const role of Object.keys(stateSave?.artifacts ?? {})) {
      roles.add(role);
    }

    for (const role of roles) {
      const roleTargets = targets.filter((target) => targetSupportsRole(target, role));
      const platformValue = choosePlatform(role);
      const canonicalPath = platformValue.canonicalPath;

      const slotEntries = new Map<string, SlotScanEntry>();
      const slotEntryLists = new Map<string, SlotScanEntry[]>();
      const slotEntryHashes = new Map<string, string>();
      const slotHashes = new Map<string, string>();
      let slotDuplicateConflict = false;
      for (const target of roleTargets) {
        const entries = save.slotFiles.get(target.core)?.get(role) ?? [];
        if (entries.length === 0) {
          continue;
        }
        const canonicalSlotPath = slotPathFor(
          config.trees.slot.root,
          target,
          save.stem,
          role,
        );
        const sorted = [...entries].sort((a, b) => {
          const aCanonical = a.path === canonicalSlotPath ? 0 : 1;
          const bCanonical = b.path === canonicalSlotPath ? 0 : 1;
          return aCanonical - bCanonical || a.path.localeCompare(b.path);
        });
        const primary = sorted[0];
        if (primary === undefined) {
          continue;
        }
        slotEntryLists.set(target.core, sorted);
        slotEntries.set(target.core, primary);
        const primaryHash = hashFileFresh(primary.path);
        slotHashes.set(target.core, primaryHash);
        for (const entry of sorted) {
          const hash = entry === primary ? primaryHash : hashFileFresh(entry.path);
          slotEntryHashes.set(entry.path, hash);
          if (hash !== primaryHash) {
            slotDuplicateConflict = true;
          }
        }
      }
      const allSlotEntries = [...slotEntryLists.values()].flat();

      const prev = stateSave?.artifacts[role];
      const H = prev?.hash;
      const pHash = platformValue.hash;
      const pPresent = platformValue.entry !== undefined;
      const slotDistinctValues = new Set(slotEntryHashes.values());
      const newSlotValues = new Set(
        [...slotDistinctValues].filter((hash) => hash !== H && hash !== pHash),
      );
      const platformDuplicateConflict =
        pPresent &&
        platformValue.duplicates.some(
          (duplicate) => hashFileFresh(duplicate.path) !== pHash,
        );

      // Companion artifacts have their own deletion lifecycle. Deleting a
      // companion removes only that companion, never the main save.
      if (role !== "main" && prev !== undefined) {
        const anySlotPresent = allSlotEntries.length > 0;
        const slotChanged = allSlotEntries.some(
          (entry) => slotEntryHashes.get(entry.path) !== H,
        );
        let detectedBy: string | undefined;

        if (prev.platformPresent && !pPresent) {
          if (!(anySlotPresent && slotChanged)) {
            detectedBy = "platform-absent";
          }
        } else if (pPresent && pHash === H) {
          const activeCores = new Set(roleTargets.map((target) => target.core));
          const disappeared = prev.slotTargets.filter(
            (core) => activeCores.has(core) && !slotEntries.has(core),
          );
          if (disappeared.length > 0 && !slotChanged) {
            detectedBy = `slot-target-absent:${disappeared[0]}`;
          }
        }

        const pendingKey = `${save.key}|${role}`;
        if (detectedBy !== undefined) {
          if (!config.policy.enableDeletions) {
            counts.observedDeletions += 1;
            log({
              level: "warn",
              event: "observed_deletion",
              key: save.key,
              role,
              detectedBy,
            });
            continue;
          }

          const pending = state.pendingDeletions[pendingKey];
          if (pending === undefined) {
            if (!dryRun) {
              state.pendingDeletions[pendingKey] = {
                firstSeen: nowIso,
                detectedBy,
              };
              stateDirty = true;
            }
            log({
              level: "info",
              event: "deletion_pending",
              key: save.key,
              role,
              detectedBy,
            });
            continue;
          }

          const elapsedMs = nowDate.getTime() - Date.parse(pending.firstSeen);
          if (elapsedMs < config.policy.deletionGraceSeconds * 1000) {
            log({ level: "info", event: "deletion_waiting", key: save.key, role });
            continue;
          }

          const filesToDelete = new Set<string>();
          for (const entry of platformValue.duplicates) {
            filesToDelete.add(entry.path);
          }
          if (platformValue.entry !== undefined) {
            filesToDelete.add(platformValue.entry.path);
          }
          for (const entry of allSlotEntries) {
            filesToDelete.add(entry.path);
          }

          for (const filePath of filesToDelete) {
            if (!existsSync(filePath)) {
              continue;
            }
            const isSlot = filePath.startsWith(config.trees.slot.root + path.sep);
            quarantineFile("deleted", filePath, {
              action: "deleted-companion",
              platform: save.platform,
              stem: save.stem,
              side: isSlot ? "slot" : "platform",
              core: isSlot
                ? path.relative(config.trees.slot.root, filePath).split(path.sep)[0]
                : undefined,
            });
            unlinkFile(filePath);
            counts.deleted += 1;
            observedHashes.delete(filePath);
          }

          removeArtifactState(save, role);
          delete state.pendingDeletions[pendingKey];
          stateDirty = true;
          log({ level: "info", event: "deleted_companion", key: save.key, role });
          continue;
        }

        if (state.pendingDeletions[pendingKey] !== undefined) {
          delete state.pendingDeletions[pendingKey];
          stateDirty = true;
          log({ level: "info", event: "deletion_cancelled", key: save.key, role });
        }
      }

      /**
       * Checks whether a target still matches the scanned hash.
       *
       * @param targetPath - Target file path to check.
       * @returns `true` when the target is unchanged.
       */
      const isTargetFresh = (targetPath: string): boolean => {
        const currentExists = existsSync(targetPath);
        const scannedHash = observedHashes.get(targetPath);
        if (currentExists) {
          let currentHash: string;
          try {
            currentHash = hashFileFresh(targetPath);
          } catch {
            return false;
          }
          return scannedHash !== undefined && scannedHash === currentHash;
        }
        return scannedHash === undefined;
      };

      /**
       * Writes the winner to every target and cleans duplicates.
       *
       * @param winnerHash - Hash of the winner contents.
       * @param winnerBytes - Bytes of the winner contents.
       * @param options - Optional conflict metadata for the write.
       * @returns `true` when all writes succeeded, else `false`.
       * @throws When a write, verification, or cleanup fails.
       */
      const writeToAll = (
        winnerHash: string,
        winnerBytes: Buffer,
        options?: { winnerSource?: string; conflicts?: boolean },
      ): boolean => {
        const destinations = new Set<string>([canonicalPath]);
        for (const target of roleTargets) {
          destinations.add(
            slotPathFor(config.trees.slot.root, target, save.stem, role),
          );
        }
        for (const destination of destinations) {
          beforeWriteCheck?.(destination);
          if (!isTargetFresh(destination)) {
            log({
              level: "warn",
              event: "target_changed_during_run",
              path: destination,
            });
            counts.skipped += 1;
            return false;
          }
        }

        // Platform side (canonical path).
        if (!ensureFile(canonicalPath, winnerHash, winnerBytes, false)) {
          return false;
        }

        // Slot targets.
        for (const target of roleTargets) {
          const targetPath = slotPathFor(
            config.trees.slot.root,
            target,
            save.stem,
            role,
          );
          const entries = slotEntryLists.get(target.core) ?? [];
          const atCanonical = entries.find((entry) => entry.path === targetPath);
          const existingHash = atCanonical === undefined
            ? undefined
            : slotEntryHashes.get(atCanonical.path);
          if (atCanonical !== undefined && existingHash === winnerHash) {
            continue;
          }
          const isRepair = atCanonical === undefined;
          if (!ensureFile(targetPath, winnerHash, winnerBytes, isRepair)) {
            return false;
          }
        }

        // All writes succeeded; converge duplicate Slot paths safely.
        for (const target of roleTargets) {
          const targetPath = slotPathFor(
            config.trees.slot.root,
            target,
            save.stem,
            role,
          );
          const entries = slotEntryLists.get(target.core) ?? [];
          for (const entry of entries) {
            if (entry.path === targetPath) {
              continue;
            }
            const duplicateHash =
              slotEntryHashes.get(entry.path) ?? hashFileFresh(entry.path);
            quarantineOnce("conflicts", entry.path, {
              action:
                duplicateHash === winnerHash
                  ? "slot-duplicate"
                  : "conflict",
              platform: save.platform,
              stem: save.stem,
              side: "slot",
              core: target.core,
            });
            unlinkFile(entry.path);
          }
        }

        // Platform path convergence and duplicate cleanup.
        if (platformValue.entry !== undefined && platformValue.entry.path !== canonicalPath) {
          quarantineOnce("conflicts", platformValue.entry.path, {
            action: "platform-path-converge",
            platform: save.platform,
            stem: save.stem,
            side: "platform",
          });
          unlinkFile(platformValue.entry.path);
        }
        for (const duplicate of platformValue.duplicates) {
          if (duplicate.path === canonicalPath) {
            continue;
          }
          const duplicateHash = hashFileFresh(duplicate.path);
          quarantineOnce("conflicts", duplicate.path, {
            action: duplicateHash === winnerHash ? "platform-duplicate" : "conflict",
            platform: save.platform,
            stem: save.stem,
            side: "platform",
          });
          unlinkFile(duplicate.path);
        }

        if (options?.winnerSource !== undefined) {
          void options.winnerSource;
        }
        return true;
      };

      /**
       * Records a write abort as an error for the role.
       *
       * @returns Nothing.
       */
      const abortWriteFailure = (): void => {
        counts.errors += 1;
        const message = `Aborting save '${save.key}' role '${role}': a target changed during reconciliation`;
        warnings.push(message);
        log({ level: "error", event: "save_write_aborted", key: save.key, role });
      };

      /**
       * Quarantines every platform and Slot copy that differs from the winner.
       *
       * @param winnerHash - Hash of the winner contents.
       * @returns Nothing.
       * @throws When a loser file cannot be copied to staging.
       */
      const quarantineLosers = (winnerHash: string): void => {
        if (platformValue.entry !== undefined && platformValue.hash !== winnerHash) {
          quarantineOnce("conflicts", platformValue.entry.path, {
            action: "conflict",
            platform: save.platform,
            stem: save.stem,
            side: "platform",
          });
        }
        for (const duplicate of platformValue.duplicates) {
          if (hashFileFresh(duplicate.path) !== winnerHash) {
            quarantineOnce("conflicts", duplicate.path, {
              action: "conflict",
              platform: save.platform,
              stem: save.stem,
              side: "platform",
            });
          }
        }
        for (const [core, entries] of slotEntryLists) {
          for (const entry of entries) {
            const hash = slotEntryHashes.get(entry.path);
            if (hash !== undefined && hash !== winnerHash) {
              quarantineOnce("conflicts", entry.path, {
                action: "conflict",
                platform: save.platform,
                stem: save.stem,
                side: "slot",
                core,
              });
            }
          }
        }
      };

      // Both sides absent.
      if (!pPresent && slotEntries.size === 0) {
        if (prev !== undefined) {
          removeArtifactState(save, role);
        }
        continue;
      }

      // Platform absent, slot present: new slot save.
      if (!pPresent && slotEntries.size > 0) {
        if (slotDistinctValues.size > 1) {
          counts.conflicts += 1;
          const winnerCore = roleTargets.find((target) => slotEntries.has(target.core))?.core;
          const winnerHash = winnerCore === undefined ? undefined : slotHashes.get(winnerCore);
          if (winnerCore === undefined || winnerHash === undefined) {
            continue;
          }
          quarantineLosers(winnerHash);
          const winnerEntry = slotEntries.get(winnerCore);
          if (winnerEntry === undefined) {
            continue;
          }
          const winnerBytes = readFileSync(winnerEntry.path);
          if (!writeToAll(winnerHash, winnerBytes, { conflicts: true })) {
            abortWriteFailure();
            continue;
          }
          setArtifactState(
            save,
            role,
            winnerHash,
            true,
            roleTargets.map((target) => target.core),
          );
        } else {
          const winnerHash = [...slotDistinctValues][0];
          if (winnerHash === undefined) {
            continue;
          }
          const winnerEntry = allSlotEntries.find(
            (entry) => slotEntryHashes.get(entry.path) === winnerHash,
          );
          if (winnerEntry === undefined) {
            continue;
          }
          const winnerBytes = readFileSync(winnerEntry.path);
          if (!writeToAll(winnerHash, winnerBytes)) {
            abortWriteFailure();
            continue;
          }
          setArtifactState(
            save,
            role,
            winnerHash,
            true,
            roleTargets.map((target) => target.core),
          );
        }
        continue;
      }

      // Platform present.
      if (pHash === undefined) {
        continue;
      }

      if (
        newSlotValues.size === 0 &&
        !platformDuplicateConflict &&
        !slotDuplicateConflict
      ) {
        const platformBytes = readFileSync(platformValue.entry!.path);
        if (!writeToAll(pHash, platformBytes)) {
          abortWriteFailure();
          continue;
        }
        setArtifactState(
          save,
          role,
          pHash,
          true,
          roleTargets.map((target) => target.core),
        );
        continue;
      }

      const platformChanged = H === undefined || pHash !== H;

      if (
        !platformChanged &&
        newSlotValues.size === 1 &&
        !platformDuplicateConflict &&
        !slotDuplicateConflict
      ) {
        const winnerHash = [...newSlotValues][0];
        if (winnerHash === undefined) {
          continue;
        }
        const winnerEntry = allSlotEntries.find(
          (entry) => slotEntryHashes.get(entry.path) === winnerHash,
        );
        if (winnerEntry === undefined) {
          continue;
        }
        const winnerBytes = readFileSync(winnerEntry.path);
        if (!writeToAll(winnerHash, winnerBytes)) {
          abortWriteFailure();
          continue;
        }
        setArtifactState(
          save,
          role,
          winnerHash,
          true,
          roleTargets.map((target) => target.core),
        );
        continue;
      }

      // Conflict.
      counts.conflicts += 1;
      let winnerHash = pHash;
      let winnerEntryPath = platformValue.entry!.path;

      if (
        config.policy.conflict === "prefer-slot" &&
        newSlotValues.size === 1 &&
        !slotDuplicateConflict
      ) {
        const slotWinnerHash = [...newSlotValues][0];
        if (slotWinnerHash !== undefined) {
          const slotWinner = allSlotEntries.find(
            (entry) => slotEntryHashes.get(entry.path) === slotWinnerHash,
          );
          if (slotWinner !== undefined) {
            winnerHash = slotWinnerHash;
            winnerEntryPath = slotWinner.path;
          }
        }
      }

      quarantineLosers(winnerHash);
      const winnerBytes = readFileSync(winnerEntryPath);
      if (!writeToAll(winnerHash, winnerBytes, { conflicts: true })) {
        abortWriteFailure();
        continue;
      }
      setArtifactState(
        save,
        role,
        winnerHash,
        true,
        roleTargets.map((target) => target.core),
      );
      log({
        level: "warn",
        event: "conflict",
        key: save.key,
        role,
        winnerHash,
        policy: config.policy.conflict,
      });
    }
    } catch (error) {
      counts.errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Error processing save '${save.key}': ${message}`);
      log({ level: "error", event: "save_error", key: save.key, message });
    } finally {
      if (!dryRun && stateDirty) {
        saveState(config.state.file, state);
        stateDirty = false;
      }
    }
  }

  processSyncthingConflicts();

  if (!dryRun) {
    const groups = new Map<string, ManifestEntry[]>();
    for (const entry of manifestEntries) {
      const list = groups.get(entry.kind) ?? [];
      list.push(entry);
      groups.set(entry.kind, list);
    }
    for (const [kind, entries] of groups) {
      const directory = path.join(config.state.stagingDir, kind, timestamp);
      mkdirSync(directory, { recursive: true });
      atomicWriteFile(
        path.join(directory, "manifest.json"),
        Buffer.from(`${JSON.stringify({ timestamp, entries }, null, 2)}\n`, "utf8"),
      );
    }
  }

  const finishedAt = new Date().toISOString();
  const summary: RunSummary = {
    trigger,
    startedAt: nowIso,
    finishedAt,
    counts,
    unresolved: unresolvedList,
    warnings,
    layoutFrozen: false,
    incompleteScan: false,
  };

  state.lastRun = {
    startedAt: nowIso,
    finishedAt,
    trigger,
    counts: { ...counts },
  };

  if (!dryRun) {
    saveState(config.state.file, state);
  }

  return { summary, state };
}

/**
 * Resolves the platform file identity for a scan entry.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param entry - Platform scan entry to identify.
 * @returns The variant and role, or `undefined` if unrecognized.
 */
function identifyPlatformIdentity(
  mapping: Mapping,
  entry: PlatformScanEntry,
): { variant: string; role: string } | undefined {
  return identifyPlatformFile(mapping, entry.platform, entry.extension);
}

/**
 * Checks whether the scan shows a layout change that must freeze the run.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @param state - Persisted state to compare with the scan.
 * @param scan - Current tree scan result.
 * @returns Whether the run must freeze and any freeze reasons.
 */
function detectLayoutFreeze(
  config: ResolvedConfig,
  mapping: Mapping,
  state: StateFile,
  scan: TreeScanResult,
): { frozen: boolean; reasons: string[] } {
  const reasons: string[] = [];

  if (scan.unexpectedSlotFiles.length > 0) {
    reasons.push(
      `Found ${scan.unexpectedSlotFiles.length} save file(s) outside the expected core-folder layout: ` +
        scan.unexpectedSlotFiles.slice(0, 3).join(", "),
    );
  }

  const unknownCoreFiles = scan.slotFiles.filter(
    (entry) => resolveCore(mapping, entry.coreFolder) === undefined,
  );

  let knownRefs = 0;
  let missingRefs = 0;
  const missingExamples: string[] = [];

  for (const saveState of Object.values(state.saves)) {
    const targets = platformTargets(mapping, saveState.platform, variantArg(saveState.variant)) ?? [];
    for (const [role, artifact] of Object.entries(saveState.artifacts)) {
      for (const core of artifact.slotTargets) {
        const target = targets.find((candidate) => candidate.core === core);
        if (target === undefined || !targetSupportsRole(target, role)) {
          continue;
        }
        knownRefs += 1;
        const expected = slotPathFor(config.trees.slot.root, target, saveState.stem, role);
        if (!existsSync(expected)) {
          missingRefs += 1;
          if (missingExamples.length < 3) {
            missingExamples.push(expected);
          }
        }
      }
    }
  }

  if (
    knownRefs > 0 &&
    missingRefs >= 3 &&
    missingRefs >= knownRefs * 0.5 &&
    (scan.unexpectedSlotFiles.length > 0 || unknownCoreFiles.length > 0)
  ) {
    reasons.push(
      `Many previously present Slot saves are missing (${missingRefs}/${knownRefs}) while unexpected layout files appeared: ` +
        missingExamples.join(", "),
    );
  }

  return { frozen: reasons.length > 0, reasons };
}
