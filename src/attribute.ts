import type { Mapping } from "./mapping.js";
import type { RomIndex } from "./rom-index.js";
import { overrideKey } from "./overrides.js";
import type { SlotScanEntry } from "./scan.js";
import {
  candidatePlatformsForCore,
  findVariant,
  normalizeName,
  resolveCore,
} from "./slot.js";

/**
 * Source that attributes a Slot save file to a platform.
 */
export type AttributionSource = "override" | "rom" | "learned" | "single";

/**
 * Platform attribution for one Slot save file.
 */
export interface SlotAttribution {
  platform: string;
  variant: string;
  resolvedCore: string;
  source: AttributionSource;
}

/**
 * Builds a normalized lookup key for a core and a save stem.
 *
 * @param core - Core folder name or canonical core name.
 * @param stem - Save file stem without the extension.
 * @returns A normalized key that identifies the core and stem pair.
 */
export function attributionKey(core: string, stem: string): string {
  return `${normalizeName(core)}|${normalizeName(stem)}`;
}

/**
 * Finds the platform attribution for a Slot save file.
 *
 * Applies an override, a single candidate, a ROM index match, or a
 * learned attribution in that order.
 *
 * @param entry - Scanned Slot save file to attribute.
 * @param mapping - Loaded platform and core mapping.
 * @param romIndex - Index of known ROM stems per platform.
 * @param overrides - Explicit platform overrides keyed by core and stem.
 * @param learned - Previously learned platform attributions.
 * @returns The platform attribution, or `undefined` when none applies.
 */
export function attributeSlotEntry(
  entry: SlotScanEntry,
  mapping: Mapping,
  romIndex: RomIndex,
  overrides: Map<string, string>,
  learned: Record<string, string>,
): SlotAttribution | undefined {
  const resolvedCore = resolveCore(mapping, entry.coreFolder);
  if (resolvedCore === undefined) {
    return undefined;
  }

  const candidates = candidatePlatformsForCore(mapping, resolvedCore);
  if (candidates.length === 0) {
    return undefined;
  }

  let platform: string | undefined;
  let source: AttributionSource | undefined;

  const override =
    overrides.get(overrideKey(resolvedCore, entry.stem)) ??
    overrides.get(overrideKey(entry.coreFolder, entry.stem));
  if (override !== undefined && mapping.platforms[override] !== undefined) {
    platform = override;
    source = "override";
  }

  if (platform === undefined) {
    if (candidates.length === 1) {
      platform = candidates[0];
      source = "single";
    } else {
      const stemKey = normalizeName(entry.stem);
      const romMatches = candidates.filter((candidate) =>
        romIndex.platforms.get(candidate)?.has(stemKey) === true,
      );
      if (romMatches.length === 1) {
        platform = romMatches[0];
        source = "rom";
      } else {
        const learnedPlatform = learned[attributionKey(resolvedCore, entry.stem)];
        if (learnedPlatform !== undefined && candidates.includes(learnedPlatform)) {
          platform = learnedPlatform;
          source = "learned";
        }
      }
    }
  }

  if (platform === undefined || source === undefined) {
    return undefined;
  }
  if (!candidates.includes(platform)) {
    return undefined;
  }

  const platformConfig = mapping.platforms[platform];
  const hasVariants =
    platformConfig?.variants !== undefined && Object.keys(platformConfig.variants).length > 0;

  let variant = "default";
  if (hasVariants) {
    const detected = findVariant(mapping, platform, {
      coreFolder: resolvedCore,
      coreExtension: entry.extension,
    });
    if (detected === undefined) {
      return undefined;
    }
    variant = detected;
  }

  return { platform, variant, resolvedCore, source };
}
