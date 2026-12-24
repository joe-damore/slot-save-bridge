import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ResolvedConfig } from "./config.js";
import type { Mapping } from "./mapping.js";
import { normalizeName, titleOf } from "./slot.js";

/**
 * Index of ROM stems grouped by platform.
 */
export interface RomIndex {
  platforms: Map<string, Map<string, string>>;
}

const cacheSchema = z.strictObject({
  version: z.literal(1),
  builtAt: z.string(),
  signature: z.string(),
  platforms: z.record(z.string(), z.record(z.string(), z.string())),
});

/**
 * Lists the ROM directories for one platform.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @param platformKey - Platform key to inspect.
 * @returns Absolute or resolved ROM directories for the platform.
 */
function platformRomDirs(
  config: ResolvedConfig,
  mapping: Mapping,
  platformKey: string,
): string[] {
  const explicit = config.roms.dirsByPlatform[platformKey];
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  if (config.roms.base === undefined) {
    return [];
  }

  const platform = mapping.platforms[platformKey];
  const names = new Set<string>([
    ...(platform?.romDirs ?? []),
    ...(platform?.folderAliases ?? []),
  ]);
  return [...names].map((name) => path.join(config.roms.base as string, name));
}

/**
 * Collects and sorts all configured ROM directories.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @returns Sorted absolute ROM directory paths.
 */
export function collectRomDirs(config: ResolvedConfig, mapping: Mapping): string[] {
  const dirs = new Set<string>();
  for (const platformKey of Object.keys(mapping.platforms)) {
    for (const dir of platformRomDirs(config, mapping, platformKey)) {
      dirs.add(path.resolve(dir));
    }
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

/**
 * Returns the path of the ROM index cache file.
 *
 * @param config - Resolved bridge configuration.
 * @returns The cache file path.
 */
export function romIndexCachePath(config: ResolvedConfig): string {
  return path.join(config.state.dir, "rom-index.json");
}

/**
 * Computes a cache signature from the mapping and ROM directories.
 *
 * @param mapping - Loaded platform and core mapping.
 * @param dirs - ROM directories included in the index.
 * @returns A hash used to detect cache invalidation.
 */
function computeSignature(mapping: Mapping, dirs: string[]): string {
  const signatureData = {
    mapping: createHash("sha256").update(JSON.stringify(mapping)).digest("hex"),
    dirs: dirs.map((dir) => {
      let mtimeMs: number | null = null;
      try {
        mtimeMs = statSync(dir).mtimeMs;
      } catch {
        mtimeMs = null;
      }
      return { dir, mtimeMs };
    }),
  };
  return createHash("sha256").update(JSON.stringify(signatureData)).digest("hex");
}

/**
 * Recursively scans one ROM directory and records ROM stems.
 *
 * @param dir - Directory to scan.
 * @param platformKey - Platform key for special cases.
 * @param acceptedExtensions - Lowercase accepted ROM extensions.
 * @param stems - Map that receives normalized stems.
 * @returns Nothing.
 */
function scanRomDirectory(
  dir: string,
  platformKey: string,
  acceptedExtensions: Set<string>,
  stems: Map<string, string>,
): void {
  if (!existsSync(dir)) {
    return;
  }

  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const entryPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      scanRomDirectory(entryPath, platformKey, acceptedExtensions, stems);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }

    const lowerName = entry.name.toLowerCase();
    const lastDot = lowerName.lastIndexOf(".");
    const extension = lastDot === -1 ? "" : lowerName.slice(lastDot + 1);
    const isPico8Png = platformKey === "pico8" && lowerName.endsWith(".p8.png");

    if (!acceptedExtensions.has(extension) && !isPico8Png) {
      continue;
    }

    const stem = normalizeName(titleOf(entry.name));
    if (stem.length > 0 && !stems.has(stem)) {
      stems.set(stem, extension);
    }
  }
}

/**
 * Builds a ROM index by scanning all configured directories.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @returns The newly built ROM index.
 */
function buildFromDirs(
  config: ResolvedConfig,
  mapping: Mapping,
): RomIndex {
  const platforms = new Map<string, Map<string, string>>();

  for (const [platformKey, platform] of Object.entries(mapping.platforms)) {
    const stems = new Map<string, string>();
    const acceptedExtensions = new Set(
      (platform.romExtensions ?? []).map((extension) => extension.toLowerCase()),
    );

    for (const dir of platformRomDirs(config, mapping, platformKey)) {
      scanRomDirectory(dir, platformKey, acceptedExtensions, stems);
    }

    platforms.set(platformKey, stems);
  }

  return { platforms };
}

/**
 * Writes the ROM index cache file.
 *
 * @param config - Resolved bridge configuration.
 * @param platforms - Platform stem data to cache.
 * @param signature - Cache signature to store.
 * @param builtAt - ISO timestamp for the cache build.
 * @throws When the cache file cannot be created or replaced.
 */
function writeCache(
  config: ResolvedConfig,
  platforms: RomIndex["platforms"],
  signature: string,
  builtAt: string,
): void {
  const cachePath = romIndexCachePath(config);
  mkdirSync(path.dirname(cachePath), { recursive: true });
  const platformData: Record<string, Record<string, string>> = {};
  for (const [platform, stems] of platforms) {
    platformData[platform] = Object.fromEntries(stems);
  }
  const payload = {
    version: 1 as const,
    builtAt,
    signature,
    platforms: platformData,
  };
  const tempPath = path.join(
    path.dirname(cachePath),
    `.rom-index-tmp-${randomBytes(6).toString("hex")}`,
  );
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tempPath, cachePath);
}

/**
 * Reads a ROM index cache when it is valid.
 *
 * @param config - Resolved bridge configuration.
 * @param signature - Expected cache signature.
 * @param now - Current time used to check cache age.
 * @returns The cached index, or `undefined` when unusable.
 */
function readCache(
  config: ResolvedConfig,
  signature: string,
  now: Date,
): RomIndex | undefined {
  const cacheMinutes = config.roms.cacheMinutes;
  if (cacheMinutes <= 0) {
    return undefined;
  }
  const cachePath = romIndexCachePath(config);
  if (!existsSync(cachePath)) {
    return undefined;
  }

  let raw: string;
  try {
    raw = readFileSync(cachePath, "utf8");
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  const checked = cacheSchema.safeParse(parsed);
  if (!checked.success) {
    return undefined;
  }
  const cache = checked.data;
  if (cache.signature !== signature) {
    return undefined;
  }
  const ageMs = now.getTime() - Date.parse(cache.builtAt);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > cacheMinutes * 60_000) {
    return undefined;
  }

  const platforms = new Map<string, Map<string, string>>();
  for (const [platform, stems] of Object.entries(cache.platforms)) {
    platforms.set(platform, new Map(Object.entries(stems)));
  }
  return { platforms };
}

/**
 * Builds a ROM index from the configured directories.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @returns The newly built ROM index.
 */
export function buildRomIndex(config: ResolvedConfig, mapping: Mapping): RomIndex {
  return buildFromDirs(config, mapping);
}

/**
 * Loads a valid ROM index cache or builds a new index.
 *
 * @param config - Resolved bridge configuration.
 * @param mapping - Loaded platform and core mapping.
 * @param options - Optional cache and time controls.
 * @returns The cached or newly built ROM index.
 */
export function loadOrBuildRomIndex(
  config: ResolvedConfig,
  mapping: Mapping,
  options: { writeCache?: boolean; now?: Date } = {},
): RomIndex {
  const now = options.now ?? new Date();
  const dirs = collectRomDirs(config, mapping);
  const signature = computeSignature(mapping, dirs);

  const cached = readCache(config, signature, now);
  if (cached !== undefined) {
    return cached;
  }

  const built = buildFromDirs(config, mapping);

  if (options.writeCache !== false && config.roms.cacheMinutes > 0) {
    try {
      writeCache(config, built.platforms, signature, now.toISOString());
    } catch {
      // The index cache is an optimization; failing to persist it must not
      // prevent the reconciliation.
    }
  }

  return built;
}

/**
 * Looks up the ROM extension for a platform and stem.
 *
 * @param index - ROM index to search.
 * @param platform - Platform key to search.
 * @param stem - Save or ROM stem to normalize.
 * @returns The recorded extension, or `undefined` if not found.
 */
export function romExtensionFor(
  index: RomIndex,
  platform: string,
  stem: string,
): string | undefined {
  return index.platforms.get(platform)?.get(normalizeName(stem));
}
