import type {
  CanonicalConfig,
  CoreSaveFolderConfig,
  Mapping,
  PlatformConfig,
  VariantWhenConfig,
} from "./mapping.js";
import { resolveCoreFolderName } from "./mapping.js";

/**
 * Resolved save folder details for one core.
 */
export interface CoreTarget {
  core: string;
  saveExtension: string;
  companions: string[];
  subdir?: string;
}

/**
 * Save file name split into stem and extension.
 */
export interface ParsedSaveName {
  stem: string;
  extension: string;
}

/**
 * Inputs used to match a platform variant.
 */
export interface AttributeLookup {
  romExtension?: string;
  coreExtension?: string;
  coreFolder?: string;
}

/**
 * Normalizes a name for case-insensitive comparisons.
 *
 * @param value - Name to normalize.
 * @returns The NFC-normalized lowercase name.
 */
export function normalizeName(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/**
 * Extracts the title stem from a ROM or save file name.
 *
 * @param romFileName - File name or path to inspect.
 * @returns The file name without directory and final extension.
 */
export function titleOf(romFileName: string): string {
  const base = romFileName.replace(/^.*[\\/]/, "");
  const lastDot = base.lastIndexOf(".");
  const bare = lastDot === -1 ? base : base.slice(0, lastDot);

  if (base.toLowerCase().endsWith(".p8.png")) {
    return bare.slice(0, -3);
  }
  return bare;
}

/**
 * Resolves a core folder name through aliases.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param coreFolder - Core folder name to resolve.
 * @returns The canonical core name, or `undefined` if unknown.
 */
export function resolveCore(mapping: Mapping, coreFolder: string): string | undefined {
  return resolveCoreFolderName(mapping, coreFolder);
}

/**
 * Builds target information for a core folder name.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param coreFolder - Core folder name to resolve.
 * @returns Core target details, or `undefined` if unavailable.
 */
export function coreTarget(mapping: Mapping, coreFolder: string): CoreTarget | undefined {
  const resolved = resolveCoreFolderName(mapping, coreFolder);
  if (resolved === undefined) {
    return undefined;
  }

  const config: CoreSaveFolderConfig | undefined = mapping.coreSaveFolders[resolved];
  if (config === undefined || config.saveExtension === undefined) {
    return undefined;
  }

  const target: CoreTarget = {
    core: resolved,
    saveExtension: config.saveExtension,
    companions: [...(config.companions ?? [])],
  };
  if (config.subdir !== undefined) {
    target.subdir = config.subdir;
  }
  return target;
}

interface PlatformSpec {
  variant: string | undefined;
  canonical: CanonicalConfig;
  targets: string[];
}

/**
 * Resolves one platform specification or variant.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to resolve.
 * @param variantName - Optional variant name for variant platforms.
 * @returns The platform specification, or `undefined` if invalid.
 */
function platformSpec(
  mapping: Mapping,
  platformKey: string,
  variantName?: string,
): PlatformSpec | undefined {
  const platform: PlatformConfig | undefined = mapping.platforms[platformKey];
  if (platform === undefined) {
    return undefined;
  }

  const variants = platform.variants;
  if (variants !== undefined && Object.keys(variants).length > 0) {
    if (variantName === undefined) {
      return undefined;
    }
    const variant = variants[variantName];
    if (variant === undefined) {
      return undefined;
    }
    return {
      variant: variantName,
      canonical: variant.canonical,
      targets: variant.targets,
    };
  }

  if (platform.targets === undefined || platform.canonical === undefined) {
    return undefined;
  }
  return {
    variant: undefined,
    canonical: platform.canonical,
    targets: platform.targets,
  };
}

/**
 * Lists the variant names for a platform.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to inspect.
 * @returns Variant names, or an empty array for simple platforms.
 */
export function listVariants(mapping: Mapping, platformKey: string): string[] {
  const platform = mapping.platforms[platformKey];
  return platform?.variants === undefined ? [] : Object.keys(platform.variants);
}

/**
 * Resolves target cores for a platform or variant.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to resolve.
 * @param variantName - Optional variant name for variant platforms.
 * @returns Target core details, or `undefined` if unresolvable.
 */
export function platformTargets(
  mapping: Mapping,
  platformKey: string,
  variantName?: string,
): CoreTarget[] | undefined {
  const spec = platformSpec(mapping, platformKey, variantName);
  if (spec === undefined) {
    return undefined;
  }

  const targets: CoreTarget[] = [];
  for (const coreName of spec.targets) {
    const target = coreTarget(mapping, coreName);
    if (target === undefined) {
      return undefined;
    }
    if (!targets.some((existing) => existing.core === target.core)) {
      targets.push(target);
    }
  }
  return targets;
}

/**
 * Resolves canonical save settings for a platform or variant.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to resolve.
 * @param variantName - Optional variant name for variant platforms.
 * @returns Canonical settings, or `undefined` if unresolvable.
 */
export function platformCanonical(
  mapping: Mapping,
  platformKey: string,
  variantName?: string,
): CanonicalConfig | undefined {
  return platformSpec(mapping, platformKey, variantName)?.canonical;
}

/**
 * Converts a string or string array to an array.
 *
 * @param value - Value to convert.
 * @returns An array, or `undefined` for an undefined value.
 */
function toArray(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return Array.isArray(value) ? value : [value];
}

/**
 * Checks whether a list contains a normalized candidate.
 *
 * @param values - Values to search.
 * @param candidate - Optional value to find.
 * @returns `true` when a normalized value matches.
 */
function includesNormalized(values: string[], candidate: string | undefined): boolean {
  if (candidate === undefined) {
    return false;
  }
  const normalized = normalizeName(candidate);
  return values.some((value) => normalizeName(value) === normalized);
}

/**
 * Checks whether a variant condition matches a lookup.
 *
 * @param when - Variant condition to test.
 * @param lookup - Attributes of the file being attributed.
 * @returns `true` when at least one configured condition matches.
 */
function matchesWhen(when: VariantWhenConfig, lookup: AttributeLookup): boolean {
  const checks: boolean[] = [];

  if (when.romExtensions !== undefined) {
    checks.push(includesNormalized(when.romExtensions, lookup.romExtension));
  }
  if (when.coreExtensions !== undefined) {
    checks.push(includesNormalized(when.coreExtensions, lookup.coreExtension));
  }
  if (when.core !== undefined) {
    const wanted = toArray(when.core) ?? [];
    const lookupCore = lookup.coreFolder;
    let matched = false;
    if (lookupCore !== undefined) {
      const normalizedLookup = normalizeName(lookupCore);
      matched = wanted.some((name) => normalizeName(name) === normalizedLookup);
    }
    checks.push(matched);
  }

  return checks.length > 0 && checks.some(Boolean);
}

/**
 * Finds the first matching variant for a platform.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to inspect.
 * @param lookup - Attributes of the file being attributed.
 * @returns The matching variant name, or `undefined` if none matches.
 */
export function findVariant(
  mapping: Mapping,
  platformKey: string,
  lookup: AttributeLookup,
): string | undefined {
  const platform = mapping.platforms[platformKey];
  if (platform?.variants === undefined) {
    return undefined;
  }

  for (const [variantName, variant] of Object.entries(platform.variants)) {
    if (matchesWhen(variant.when, lookup)) {
      return variantName;
    }
  }
  return undefined;
}

/**
 * Finds an imposed core for a ROM extension.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to inspect.
 * @param romExtension - ROM file extension to match.
 * @returns The imposed core name, or `undefined` if none applies.
 */
export function imposedCoreFor(
  mapping: Mapping,
  platformKey: string,
  romExtension: string | undefined,
): string | undefined {
  if (romExtension === undefined) {
    return undefined;
  }

  const platform = mapping.platforms[platformKey];
  for (const imposed of platform?.imposedCore ?? []) {
    if (includesNormalized(imposed.romExtensions, romExtension)) {
      return resolveCore(mapping, imposed.core);
    }
  }
  return undefined;
}

/**
 * Lists platforms that use a core as a target.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param coreFolder - Core folder name to resolve.
 * @returns Platform keys that target the core.
 */
export function candidatePlatformsForCore(
  mapping: Mapping,
  coreFolder: string,
): string[] {
  const resolved = resolveCore(mapping, coreFolder);
  if (resolved === undefined) {
    return [];
  }

  const platforms: string[] = [];
  for (const [platformKey, platform] of Object.entries(mapping.platforms)) {
    const targetNames: string[] = [];
    if (platform.targets !== undefined) {
      targetNames.push(...platform.targets);
    }
    for (const variant of Object.values(platform.variants ?? {})) {
      targetNames.push(...variant.targets);
    }

    if (
      targetNames.some((target) => resolveCore(mapping, target) === resolved) &&
      !platforms.includes(platformKey)
    ) {
      platforms.push(platformKey);
    }
  }
  return platforms;
}

/**
 * Collects all save file suffixes from the mapping.
 *
 * @param mapping - Loaded platform and core mapping.
 * @returns Sorted suffixes, longest first.
 */
export function saveSuffixes(mapping: Mapping): string[] {
  const suffixes = new Set<string>();

  /**
   * Adds one extension to the suffix set.
   *
   * @param extension - Optional extension to add.
   * @returns Nothing.
   */
  const add = (extension: string | undefined): void => {
    if (extension !== undefined) {
      suffixes.add(extension.toLowerCase());
    }
  };

  for (const core of Object.values(mapping.coreSaveFolders)) {
    add(core.saveExtension);
    for (const companion of core.companions ?? []) {
      add(companion);
    }
  }

  for (const platform of Object.values(mapping.platforms)) {
    add(platform.canonical?.main);
    for (const companion of platform.canonical?.companions ?? []) {
      add(companion);
    }
    for (const extension of platform.acceptedExtensions ?? []) {
      add(extension);
    }
    for (const variant of Object.values(platform.variants ?? {})) {
      add(variant.canonical.main);
      for (const companion of variant.canonical.companions ?? []) {
        add(companion);
      }
    }
  }

  // Slot exports an optional .rtc beside the main save for any core.
  add("rtc");

  return [...suffixes].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * Variant and role identity for a platform save file.
 */
export interface PlatformFileIdentity {
  variant: string;
  role: string;
}

/**
 * Resolves the role of a platform file extension.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to inspect.
 * @param canonical - Canonical save settings for the platform.
 * @param targetNames - Target core names for the platform.
 * @param extension - File extension to classify.
 * @returns The role name, or `undefined` if not accepted.
 */
function specExtensions(
  mapping: Mapping,
  platformKey: string,
  canonical: CanonicalConfig,
  targetNames: string[],
  extension: string,
): string | undefined {
  const platform = mapping.platforms[platformKey];
  const lowerExtension = extension.toLowerCase();

  const mainExtensions = new Set<string>();

  /**
   * Adds one main-save extension to the set.
   *
   * @param value - Optional extension to add.
   * @returns Nothing.
   */
  const addMain = (value: string | undefined): void => {
    if (value !== undefined) {
      mainExtensions.add(value.toLowerCase());
    }
  };

  addMain(canonical.main);
  for (const coreName of targetNames) {
    const target = coreTarget(mapping, coreName);
    addMain(target?.saveExtension);
  }
  for (const alias of platform?.acceptedExtensions ?? []) {
    addMain(alias);
  }
  if (mainExtensions.has(lowerExtension)) {
    return "main";
  }

  const companionExtensions = new Set<string>();

  /**
   * Adds one companion extension to the set.
   *
   * @param value - Optional extension to add.
   * @returns Nothing.
   */
  const addCompanion = (value: string | undefined): void => {
    if (value !== undefined) {
      companionExtensions.add(value.toLowerCase());
    }
  };

  for (const companion of canonical.companions ?? []) {
    addCompanion(companion);
  }
  for (const coreName of targetNames) {
    const target = coreTarget(mapping, coreName);
    for (const companion of target?.companions ?? []) {
      addCompanion(companion);
    }
  }

  return companionExtensions.has(lowerExtension) ? lowerExtension : undefined;
}

/**
 * Identifies the variant and role of a platform save file.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to inspect.
 * @param extension - File extension to classify.
 * @returns The file identity, or `undefined` if unrecognized.
 */
export function identifyPlatformFile(
  mapping: Mapping,
  platformKey: string,
  extension: string,
): PlatformFileIdentity | undefined {
  const platform = mapping.platforms[platformKey];
  if (platform === undefined) {
    return undefined;
  }

  const variants = platform.variants;
  if (variants !== undefined && Object.keys(variants).length > 0) {
    const matches: PlatformFileIdentity[] = [];
    for (const [variantName, variant] of Object.entries(variants)) {
      const role = specExtensions(
        mapping,
        platformKey,
        variant.canonical,
        variant.targets,
        extension,
      );
      if (role !== undefined) {
        matches.push({ variant: variantName, role });
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  if (platform.canonical === undefined || platform.targets === undefined) {
    return undefined;
  }
  const role = specExtensions(
    mapping,
    platformKey,
    platform.canonical,
    platform.targets,
    extension,
  );
  return role === undefined ? undefined : { variant: "default", role };
}

/**
 * Splits a save file name into stem and recognized suffix.
 *
 * @param fileName - File name or path to parse.
 * @param mapping - Loaded platform and core mapping.
 * @returns The parsed name, or `undefined` if unrecognized.
 */
export function parseSaveFileName(
  fileName: string,
  mapping: Mapping,
): ParsedSaveName | undefined {
  const base = fileName.replace(/^.*[\\/]/, "");
  const lower = base.toLowerCase();

  for (const suffix of saveSuffixes(mapping)) {
    const dotted = `.${suffix}`;
    if (base.length > dotted.length && lower.endsWith(dotted)) {
      return {
        stem: base.slice(0, -dotted.length),
        extension: suffix,
      };
    }
  }
  return undefined;
}
