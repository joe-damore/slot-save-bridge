import { readFileSync } from "node:fs";
import { z } from "zod";

const extensionSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*$/, "extension must not start with a dot");

const nonEmpty = z.string().min(1);

const coreSaveFolderSchema = z.strictObject({
  saveExtension: extensionSchema.optional(),
  companions: z.array(extensionSchema).optional(),
  subdir: nonEmpty.optional(),
  aliasOf: nonEmpty.optional(),
});

const canonicalSchema = z.strictObject({
  main: extensionSchema,
  companions: z.array(extensionSchema).optional(),
});

const imposedCoreSchema = z.strictObject({
  romExtensions: z.array(extensionSchema).min(1),
  core: nonEmpty,
});

const variantWhenSchema = z.strictObject({
  romExtensions: z.array(extensionSchema).min(1).optional(),
  coreExtensions: z.array(extensionSchema).min(1).optional(),
  core: z.union([nonEmpty, z.array(nonEmpty).min(1)]).optional(),
});

const variantSchema = z.strictObject({
  when: variantWhenSchema,
  canonical: canonicalSchema,
  targets: z.array(nonEmpty).min(1),
});

const platformSchema = z.strictObject({
  romDirs: z.array(nonEmpty).optional(),
  romExtensions: z.array(extensionSchema).optional(),
  canonical: canonicalSchema.optional(),
  targets: z.array(nonEmpty).min(1).optional(),
  imposedCore: z.array(imposedCoreSchema).optional(),
  variants: z.record(nonEmpty, variantSchema).optional(),
  acceptedExtensions: z.array(extensionSchema).optional(),
  folderAliases: z.array(nonEmpty).optional(),
  layout: z.enum(["core", "flat", "platform"]).optional(),
});

/**
 * Schema for the complete platform and core mapping.
 */
export const mappingSchema = z.strictObject({
  version: z.number().int().positive(),
  coreSaveFolders: z.record(nonEmpty, coreSaveFolderSchema),
  platforms: z.record(nonEmpty, platformSchema),
});

/**
 * Configuration for one core save folder.
 */
export type CoreSaveFolderConfig = z.infer<typeof coreSaveFolderSchema>;

/**
 * Canonical save names for one platform or variant.
 */
export type CanonicalConfig = z.infer<typeof canonicalSchema>;

/**
 * Rule that forces a core for selected ROM extensions.
 */
export type ImposedCoreConfig = z.infer<typeof imposedCoreSchema>;

/**
 * Conditions that select a platform variant.
 */
export type VariantWhenConfig = z.infer<typeof variantWhenSchema>;

/**
 * Configuration for one platform variant.
 */
export type VariantConfig = z.infer<typeof variantSchema>;

/**
 * Configuration for one platform.
 */
export type PlatformConfig = z.infer<typeof platformSchema>;

/**
 * Complete platform and core mapping.
 */
export type Mapping = z.infer<typeof mappingSchema>;

/**
 * Error raised when mapping data is invalid.
 */
export class MappingError extends Error {
  readonly issues: string[];

  /**
   * Creates a mapping error.
   *
   * @param message - Human-readable error message.
   * @param issues - Detailed validation issues.
   */
  constructor(message: string, issues: string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
    this.name = "MappingError";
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
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/**
 * Resolves a core folder name through alias chains.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param name - Core folder name or alias to resolve.
 * @returns The canonical core name, or `undefined` if unresolved.
 */
export function resolveCoreFolderName(mapping: Mapping, name: string): string | undefined {
  let current: string | undefined = name;
  const seen = new Set<string>();

  while (current !== undefined) {
    if (seen.has(current)) {
      return undefined;
    }
    seen.add(current);

    const core: CoreSaveFolderConfig | undefined = mapping.coreSaveFolders[current];
    if (core === undefined) {
      return undefined;
    }
    if (core.aliasOf === undefined) {
      return current;
    }
    current = core.aliasOf;
  }

  return undefined;
}

/**
 * Checks whether a core name resolves to a valid core.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param name - Core name to check.
 * @returns `true` when the core name resolves.
 */
function coreHasValidAliasChain(mapping: Mapping, name: string): boolean {
  return resolveCoreFolderName(mapping, name) !== undefined;
}

/**
 * Checks mapping semantics beyond the JSON schema.
 *
 * @param mapping - Loaded platform and core mapping to validate.
 * @throws When alias, variant, target, or imposed core rules fail.
 */
export function validateMappingSemantics(mapping: Mapping): void {
  const issues: string[] = [];

  for (const [coreName, core] of Object.entries(mapping.coreSaveFolders)) {
    const hasAlias = core.aliasOf !== undefined;
    const hasSave = core.saveExtension !== undefined;

    if (hasAlias === hasSave) {
      issues.push(
        `coreSaveFolders.${coreName}: define exactly one of saveExtension or aliasOf`,
      );
    }

    if (hasAlias) {
      if (core.companions !== undefined && core.companions.length > 0) {
        issues.push(`coreSaveFolders.${coreName}: an alias must not define companions`);
      }
      if (core.subdir !== undefined) {
        issues.push(`coreSaveFolders.${coreName}: an alias must not define subdir`);
      }
      if (!coreHasValidAliasChain(mapping, coreName)) {
        issues.push(
          `coreSaveFolders.${coreName}: alias target '${core.aliasOf ?? ""}' does not resolve`,
        );
      }
    }
  }

  for (const [platformKey, platform] of Object.entries(mapping.platforms)) {
    const variants = platform.variants;
    const hasVariants = variants !== undefined && Object.keys(variants).length > 0;
    const hasTopLevel = platform.targets !== undefined || platform.canonical !== undefined;

    if (hasVariants && hasTopLevel) {
      issues.push(
        `platforms.${platformKey}: define either variants or top-level targets/canonical, not both`,
      );
    }

    /**
     * Checks target core names for one platform or variant.
     *
     * @param label - Mapping path used in issue messages.
     * @param targets - Target core names to check.
     * @returns Nothing.
     */
    const validateTargets = (label: string, targets: string[] | undefined): void => {
      if (targets === undefined || targets.length === 0) {
        issues.push(`${label}: targets are required`);
        return;
      }
      for (const target of targets) {
        const core = mapping.coreSaveFolders[target];
        if (core === undefined) {
          issues.push(`${label}: unknown core '${target}'`);
        } else if (core.aliasOf !== undefined) {
          issues.push(`${label}: alias core '${target}' cannot be a target`);
        }
      }
    };

    if (hasVariants) {
      for (const [variantName, variant] of Object.entries(variants)) {
        validateTargets(`platforms.${platformKey}.variants.${variantName}`, variant.targets);
        const whenCores = variant.when.core;
        const coreNames =
          whenCores === undefined ? [] : Array.isArray(whenCores) ? whenCores : [whenCores];
        for (const coreName of coreNames) {
          if (mapping.coreSaveFolders[coreName] === undefined) {
            issues.push(
              `platforms.${platformKey}.variants.${variantName}: unknown core '${coreName}' in when.core`,
            );
          }
        }
      }
    } else {
      validateTargets(`platforms.${platformKey}`, platform.targets);
      if (platform.canonical === undefined) {
        issues.push(`platforms.${platformKey}: canonical is required`);
      }
    }

    for (const imposed of platform.imposedCore ?? []) {
      const core = mapping.coreSaveFolders[imposed.core];
      if (core === undefined) {
        issues.push(
          `platforms.${platformKey}.imposedCore: unknown core '${imposed.core}'`,
        );
      } else if (core.aliasOf !== undefined) {
        issues.push(
          `platforms.${platformKey}.imposedCore: alias core '${imposed.core}' cannot be imposed`,
        );
      } else if (
        platform.targets !== undefined &&
        !platform.targets.includes(imposed.core)
      ) {
        issues.push(
          `platforms.${platformKey}.imposedCore: core '${imposed.core}' is not in targets`,
        );
      }
    }
  }

  if (issues.length > 0) {
    throw new MappingError("Invalid mapping", issues);
  }
}

/**
 * Parses and validates mapping data.
 *
 * @param data - Parsed JSON data to validate.
 * @returns The validated mapping.
 * @throws When the schema or semantic checks fail.
 */
export function parseMapping(data: unknown): Mapping {
  const result = mappingSchema.safeParse(data);
  if (!result.success) {
    throw new MappingError("Invalid mapping schema", formatZodIssues(result.error));
  }

  validateMappingSemantics(result.data);
  return result.data;
}

/**
 * Loads and validates a mapping JSON file.
 *
 * @param filePath - Path of the mapping JSON file.
 * @returns The validated mapping.
 * @throws When the file cannot be read, parsed, or validated.
 */
export function loadMapping(filePath: string): Mapping {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new MappingError(`Cannot read mapping file '${filePath}': ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new MappingError(`Cannot parse mapping file '${filePath}': ${message}`);
  }

  try {
    return parseMapping(parsed);
  } catch (error) {
    if (error instanceof MappingError) {
      throw new MappingError(`Invalid mapping file '${filePath}' (${error.message})`, error.issues);
    }
    throw error;
  }
}
