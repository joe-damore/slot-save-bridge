import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";

const artifactSchema = z.strictObject({
  hash: z.string().min(1),
  platformPresent: z.boolean(),
  slotPresent: z.boolean(),
  slotTargets: z.array(z.string().min(1)),
});

const saveSchema = z.strictObject({
  platform: z.string().min(1),
  stem: z.string().min(1),
  variant: z.string().min(1),
  artifacts: z.record(z.string().min(1), artifactSchema),
});

const pendingDeletionSchema = z.strictObject({
  firstSeen: z.string().min(1),
  detectedBy: z.string().min(1),
});

const lastRunSchema = z.strictObject({
  startedAt: z.string(),
  finishedAt: z.string(),
  trigger: z.string(),
  counts: z.record(z.string(), z.number()),
});

const stateSchema = z.strictObject({
  version: z.literal(2),
  lastRun: lastRunSchema.optional(),
  attribution: z.record(z.string(), z.string()).default({}),
  saves: z.record(z.string(), saveSchema).default({}),
  pendingDeletions: z.record(z.string(), pendingDeletionSchema).default({}),
});

/**
 * Saved state for one artifact role.
 */
export type StateArtifact = z.infer<typeof artifactSchema>;

/**
 * Saved state for one logical save.
 */
export type StateSave = z.infer<typeof saveSchema>;

/**
 * Saved state for one pending deletion.
 */
export type PendingDeletion = z.infer<typeof pendingDeletionSchema>;

/**
 * Complete persisted bridge state.
 */
export type StateFile = z.infer<typeof stateSchema>;

/**
 * Error raised when state data is missing or invalid.
 */
export class StateError extends Error {
  readonly kind: "missing" | "corrupt";

  /**
   * Creates a state error.
   *
   * @param kind - Error category for the state problem.
   * @param message - Human-readable error message.
   */
  constructor(kind: "missing" | "corrupt", message: string) {
    super(message);
    this.name = "StateError";
    this.kind = kind;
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
 * Creates a new empty state object.
 *
 * @returns A fresh state with no saves or attributions.
 */
export function emptyState(): StateFile {
  return {
    version: 2,
    attribution: {},
    saves: {},
    pendingDeletions: {},
  };
}

/**
 * Validates parsed state data.
 *
 * @param data - Parsed JSON data to validate.
 * @returns The validated state.
 * @throws When the data does not match the state schema.
 */
export function parseState(data: unknown): StateFile {
  const result = stateSchema.safeParse(data);
  if (!result.success) {
    throw new StateError(
      "corrupt",
      `Invalid state schema: ${formatZodIssues(result.error).join("; ")}`,
    );
  }
  return result.data;
}

/**
 * Loads and validates the persisted state file.
 *
 * @param filePath - Path of the state JSON file.
 * @returns The loaded state.
 * @throws When the file is missing, unreadable, or invalid.
 */
export function loadState(filePath: string): StateFile {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new StateError("missing", `State file does not exist: ${filePath}`);
    }
    throw new StateError("corrupt", `Cannot read state file '${filePath}': ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StateError("corrupt", `Cannot parse state file '${filePath}': ${message}`);
  }

  try {
    return parseState(parsed);
  } catch (error) {
    if (error instanceof StateError) {
      throw new StateError("corrupt", `Invalid state file '${filePath}' (${error.message})`);
    }
    throw error;
  }
}

/**
 * Flushes directory metadata to disk when supported.
 *
 * @param directory - Directory path to flush.
 * @returns Nothing.
 */
function fsyncDirectory(directory: string): void {
  try {
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems do not support fsync on directories.
  }
}

/**
 * Writes state atomically and keeps a backup of the old file.
 *
 * @param filePath - Path of the state JSON file.
 * @param state - State data to write.
 * @throws When the state file cannot be written or replaced.
 */
export function saveState(filePath: string, state: StateFile): void {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });

  if (existsSync(filePath)) {
    copyFileSync(filePath, `${filePath}.bak`);
  }

  const tempPath = path.join(
    directory,
    `.state-tmp-${randomBytes(6).toString("hex")}`,
  );
  const serialized = `${JSON.stringify(state, null, 2)}\n`;

  const fd = openSync(tempPath, "w");
  try {
    writeSync(fd, serialized);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  renameSync(tempPath, filePath);
  fsyncDirectory(directory);
}
