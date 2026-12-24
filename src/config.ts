import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Mapping } from "./mapping.js";

const nonEmpty = z.string().min(1);

const guardsSchema = z.array(nonEmpty).optional();

const rawConfigSchema = z.strictObject({
  trees: z.strictObject({
    slot: z.strictObject({
      root: nonEmpty,
      guards: guardsSchema,
    }),
    platforms: z.record(
      nonEmpty,
      z.strictObject({
        dir: nonEmpty,
        guards: guardsSchema,
      }),
    ),
  }),
  mappingFile: nonEmpty.optional(),
  roms: z
    .strictObject({
      base: nonEmpty.optional(),
      dirsByPlatform: z.record(nonEmpty, z.array(nonEmpty).min(1)).optional(),
      cacheMinutes: z.number().int().nonnegative().optional(),
    })
    .optional(),
  state: z
    .strictObject({
      dir: nonEmpty.optional(),
      file: nonEmpty.optional(),
      lockFile: nonEmpty.optional(),
      stagingDir: nonEmpty.optional(),
      overridesFile: nonEmpty.optional(),
    })
    .optional(),
  policy: z
    .strictObject({
      conflict: z.enum(["prefer-platform", "prefer-slot"]).optional(),
      enableDeletions: z.boolean().optional(),
      deletionGraceSeconds: z.number().int().nonnegative().optional(),
      quarantineSyncthingConflicts: z.boolean().optional(),
      maxSaveBytes: z.number().int().positive().optional(),
    })
    .optional(),
});

/**
 * Validated configuration data before path resolution.
 */
export type RawConfig = z.infer<typeof rawConfigSchema>;

/**
 * Resolved Slot tree settings.
 */
export interface ResolvedTree {
  root: string;
  guards: string[];
}

/**
 * Resolved platform tree settings.
 */
export interface ResolvedPlatformTree {
  dir: string;
  guards: string[];
}

/**
 * Resolved ROM directory and cache settings.
 */
export interface ResolvedRomsConfig {
  base: string | undefined;
  dirsByPlatform: Record<string, string[]>;
  cacheMinutes: number;
}

/**
 * Resolved state and staging file paths.
 */
export interface ResolvedStateConfig {
  dir: string;
  file: string;
  lockFile: string;
  stagingDir: string;
  overridesFile: string;
}

/**
 * Resolved reconciliation policy settings.
 */
export interface ResolvedPolicyConfig {
  conflict: "prefer-platform" | "prefer-slot";
  enableDeletions: boolean;
  deletionGraceSeconds: number;
  quarantineSyncthingConflicts: boolean;
  maxSaveBytes: number;
}

/**
 * Fully resolved bridge configuration with absolute paths.
 */
export interface ResolvedConfig {
  configPath: string;
  configDir: string;
  mappingFile: string;
  trees: {
    slot: ResolvedTree;
    platforms: Record<string, ResolvedPlatformTree>;
  };
  roms: ResolvedRomsConfig;
  state: ResolvedStateConfig;
  policy: ResolvedPolicyConfig;
}

/**
 * Error raised when configuration data is invalid.
 */
export class ConfigError extends Error {
  readonly issues: string[];

  /**
   * Creates a configuration error.
   *
   * @param message - Human-readable error message.
   * @param issues - Detailed validation issues.
   */
  constructor(message: string, issues: string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/**
 * Formats Zod validation issues as readable strings.
 *
 * @param error - Zod validation error to format.
 * @returns One formatted issue string per validation error.
 */
function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const issuePath = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${issuePath}: ${issue.message}`;
  });
}

/**
 * Resolves a path value against a base directory.
 *
 * @param base - Base directory for relative values.
 * @param value - Absolute or relative path value.
 * @returns A normalized absolute path.
 */
function resolvePath(base: string, value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(base, value);
}

/**
 * Checks whether a child path is strictly inside a parent path.
 *
 * @param child - Candidate child path.
 * @param parent - Candidate parent path.
 * @returns `true` when the child is inside the parent.
 */
function isInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Validates raw configuration data.
 *
 * @param data - Parsed JSON data to validate.
 * @returns The validated raw configuration.
 * @throws When the data does not match the configuration schema.
 */
export function parseRawConfig(data: unknown): RawConfig {
  const result = rawConfigSchema.safeParse(data);
  if (!result.success) {
    throw new ConfigError("Invalid config schema", formatZodIssues(result.error));
  }
  return result.data;
}

/**
 * Resolves raw configuration values to absolute paths and defaults.
 *
 * @param raw - Validated raw configuration data.
 * @param configPath - Path of the configuration file.
 * @returns The resolved configuration.
 * @throws When configured paths overlap in an invalid way.
 */
export function resolveConfig(raw: RawConfig, configPath: string): ResolvedConfig {
  const absoluteConfigPath = path.resolve(configPath);
  const configDir = path.dirname(absoluteConfigPath);

  /**
   * Resolves a path relative to the configuration directory.
   *
   * @param value - Absolute or relative path value.
   * @returns A normalized absolute path.
   */
  const fromConfig = (value: string): string => resolvePath(configDir, value);

  const stateDirValue = raw.state?.dir ?? ".";
  const stateDir = fromConfig(stateDirValue);

  /**
   * Resolves a path relative to the state directory.
   *
   * @param value - Absolute or relative path value.
   * @returns A normalized absolute path.
   */
  const fromState = (value: string): string => resolvePath(stateDir, value);

  const resolved: ResolvedConfig = {
    configPath: absoluteConfigPath,
    configDir,
    mappingFile: fromConfig(raw.mappingFile ?? "mapping.json"),
    trees: {
      slot: {
        root: fromConfig(raw.trees.slot.root),
        guards: (raw.trees.slot.guards ?? []).map(fromConfig),
      },
      platforms: Object.fromEntries(
        Object.entries(raw.trees.platforms).map(([platform, tree]) => [
          platform,
          {
            dir: fromConfig(tree.dir),
            guards: (tree.guards ?? []).map(fromConfig),
          },
        ]),
      ),
    },
    roms: {
      base: raw.roms?.base === undefined ? undefined : fromConfig(raw.roms.base),
      dirsByPlatform: Object.fromEntries(
        Object.entries(raw.roms?.dirsByPlatform ?? {}).map(([platform, dirs]) => [
          platform,
          dirs.map(fromConfig),
        ]),
      ),
      cacheMinutes: raw.roms?.cacheMinutes ?? 10,
    },
    state: {
      dir: stateDir,
      file: fromState(raw.state?.file ?? "state.json"),
      lockFile: fromState(raw.state?.lockFile ?? "lock"),
      stagingDir: fromState(raw.state?.stagingDir ?? "staging"),
      overridesFile: fromState(raw.state?.overridesFile ?? "overrides.json"),
    },
    policy: {
      conflict: raw.policy?.conflict ?? "prefer-platform",
      enableDeletions: raw.policy?.enableDeletions ?? true,
      deletionGraceSeconds: raw.policy?.deletionGraceSeconds ?? 60,
      quarantineSyncthingConflicts: raw.policy?.quarantineSyncthingConflicts ?? true,
      maxSaveBytes: raw.policy?.maxSaveBytes ?? 16 * 1024 * 1024,
    },
  };

  const issues: string[] = [];
  if (isInside(resolved.state.stagingDir, resolved.trees.slot.root)) {
    issues.push("state.stagingDir must not be inside trees.slot.root");
  }
  for (const [platform, tree] of Object.entries(resolved.trees.platforms)) {
    if (isInside(resolved.state.stagingDir, tree.dir)) {
      issues.push(`state.stagingDir must not be inside trees.platforms.${platform}.dir`);
    }
  }
  if (issues.length > 0) {
    throw new ConfigError("Invalid config paths", issues);
  }

  return resolved;
}

/**
 * Checks that configured platforms exist in the mapping.
 *
 * @param config - Resolved configuration to check.
 * @param mapping - Loaded platform and core mapping.
 * @throws When a configured platform is not defined in the mapping.
 */
export function validateConfigWithMapping(config: ResolvedConfig, mapping: Mapping): void {
  const issues: string[] = [];
  for (const platform of Object.keys(config.trees.platforms)) {
    if (mapping.platforms[platform] === undefined) {
      issues.push(`trees.platforms.${platform}: platform is not defined in mapping`);
    }
  }
  if (issues.length > 0) {
    throw new ConfigError("Config and mapping mismatch", issues);
  }
}

/**
 * Loads, validates, and resolves a configuration file.
 *
 * @param configPath - Path of the JSON configuration file.
 * @returns The resolved configuration.
 * @throws When the file cannot be read, parsed, or validated.
 */
export function loadConfig(configPath: string): ResolvedConfig {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read config file '${configPath}': ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot parse config file '${configPath}': ${message}`);
  }

  let config: RawConfig;
  try {
    config = parseRawConfig(parsed);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`Invalid config file '${configPath}' (${error.message})`, error.issues);
    }
    throw error;
  }

  return resolveConfig(config, configPath);
}
