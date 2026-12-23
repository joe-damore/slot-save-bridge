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

export type StateArtifact = z.infer<typeof artifactSchema>;
export type StateSave = z.infer<typeof saveSchema>;
export type PendingDeletion = z.infer<typeof pendingDeletionSchema>;
export type StateFile = z.infer<typeof stateSchema>;

export class StateError extends Error {
  readonly kind: "missing" | "corrupt";

  constructor(kind: "missing" | "corrupt", message: string) {
    super(message);
    this.name = "StateError";
    this.kind = kind;
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const issuePath = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${issuePath}: ${issue.message}`;
  });
}

export function emptyState(): StateFile {
  return {
    version: 2,
    attribution: {},
    saves: {},
    pendingDeletions: {},
  };
}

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
