import type {
  CanonicalConfig,
  CoreSaveFolderConfig,
  Mapping,
  PlatformConfig,
  VariantWhenConfig,
} from "./mapping.js";
import { resolveCoreFolderName } from "./mapping.js";

export interface CoreTarget {
  core: string;
  saveExtension: string;
  companions: string[];
  subdir?: string;
}

export interface ParsedSaveName {
  stem: string;
  extension: string;
}

export interface AttributeLookup {
  romExtension?: string;
  coreExtension?: string;
  coreFolder?: string;
}

export function normalizeName(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

export function titleOf(romFileName: string): string {
  const base = romFileName.replace(/^.*[\\/]/, "");
  const lastDot = base.lastIndexOf(".");
  const bare = lastDot === -1 ? base : base.slice(0, lastDot);

  if (base.toLowerCase().endsWith(".p8.png")) {
    return bare.slice(0, -3);
  }
  return bare;
}

export function resolveCore(mapping: Mapping, coreFolder: string): string | undefined {
  return resolveCoreFolderName(mapping, coreFolder);
}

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

export function listVariants(mapping: Mapping, platformKey: string): string[] {
  const platform = mapping.platforms[platformKey];
  return platform?.variants === undefined ? [] : Object.keys(platform.variants);
}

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

export function platformCanonical(
  mapping: Mapping,
  platformKey: string,
  variantName?: string,
): CanonicalConfig | undefined {
  return platformSpec(mapping, platformKey, variantName)?.canonical;
}

function toArray(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return Array.isArray(value) ? value : [value];
}

function includesNormalized(values: string[], candidate: string | undefined): boolean {
  if (candidate === undefined) {
    return false;
  }
  const normalized = normalizeName(candidate);
  return values.some((value) => normalizeName(value) === normalized);
}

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

export function saveSuffixes(mapping: Mapping): string[] {
  const suffixes = new Set<string>();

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

export interface PlatformFileIdentity {
  variant: string;
  role: string;
}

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
