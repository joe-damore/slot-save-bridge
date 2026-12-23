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

export type OverrideEntry = z.infer<typeof overrideEntrySchema>;

export class OverridesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OverridesError";
  }
}

export function overrideKey(core: string, stem: string): string {
  return `${normalizeName(core)}|${normalizeName(stem)}`;
}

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
