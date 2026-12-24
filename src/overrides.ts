import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { normalizeName } from "./slot.js";

const overrideEntrySchema = z.strictObject({
  core: z.string().min(1),
  stem: z.string().min(1),
  platform: z.string().min(1),
});

const overridesSchema = z.strictObject({
  overrides: z.array(overrideEntrySchema).default([]),
});

/**
 * Explicit platform override for a core and save stem pair.
 */
export type OverrideEntry = z.infer<typeof overrideEntrySchema>;

/**
 * Error raised when an overrides file cannot be loaded or validated.
 */
export class OverridesError extends Error {
  /**
   * Creates an overrides error.
   *
   * @param message - Human-readable error message.
   */
  constructor(message: string) {
    super(message);
    this.name = "OverridesError";
  }
}

/**
 * Builds a normalized override lookup key.
 *
 * @param core - Core folder name or canonical core name.
 * @param stem - Save file stem without the extension.
 * @returns A normalized key that identifies the core and stem pair.
 */
export function overrideKey(core: string, stem: string): string {
  return `${normalizeName(core)}|${normalizeName(stem)}`;
}

/**
 * Loads explicit platform overrides from a JSON file.
 *
 * @param filePath - Path of the overrides JSON file.
 * @returns A map of normalized core and stem keys to platform names.
 * @throws When the file cannot be read, parsed, or validated.
 */
export function loadOverrides(filePath: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!existsSync(filePath)) {
    return result;
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new OverridesError(`Cannot read overrides file '${filePath}': ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new OverridesError(`Cannot parse overrides file '${filePath}': ${message}`);
  }

  const checked = overridesSchema.safeParse(parsed);
  if (!checked.success) {
    const issues = checked.error.issues.map((issue) => {
      const issuePath = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${issuePath}: ${issue.message}`;
    });
    throw new OverridesError(`Invalid overrides file '${filePath}': ${issues.join("; ")}`);
  }

  for (const entry of checked.data.overrides) {
    result.set(overrideKey(entry.core, entry.stem), entry.platform);
  }
  return result;
}
