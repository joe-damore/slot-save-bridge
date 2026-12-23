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

export type RawConfig = z.infer<typeof rawConfigSchema>;

export interface ResolvedTree {
  root: string;
  guards: string[];
}

export interface ResolvedPlatformTree {
  dir: string;
  guards: string[];
}

export interface ResolvedRomsConfig {
  base: string | undefined;
  dirsByPlatform: Record<string, string[]>;
  cacheMinutes: number;
}

export interface ResolvedStateConfig {
  dir: string;
  file: string;
  lockFile: string;
  stagingDir: string;
  overridesFile: string;
}

export interface ResolvedPolicyConfig {
  conflict: "prefer-platform" | "prefer-slot";
  enableDeletions: boolean;
  deletionGraceSeconds: number;
  quarantineSyncthingConflicts: boolean;
  maxSaveBytes: number;
}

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

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const issuePath = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${issuePath}: ${issue.message}`;
  });
}

function resolvePath(base: string, value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(base, value);
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function parseRawConfig(data: unknown): RawConfig {
  const result = rawConfigSchema.safeParse(data);
  if (!result.success) {
    throw new ConfigError("Invalid config schema", formatZodIssues(result.error));
  }
  return result.data;
}

export function resolveConfig(raw: RawConfig, configPath: string): ResolvedConfig {
  const absoluteConfigPath = path.resolve(configPath);
  const configDir = path.dirname(absoluteConfigPath);
  const fromConfig = (value: string): string => resolvePath(configDir, value);

  const stateDirValue = raw.state?.dir ?? ".";
  const stateDir = fromConfig(stateDirValue);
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
