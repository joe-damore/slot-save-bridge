import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export class LockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockError";
  }
}

export function acquireLock(lockFile: string): () => void {
  const directory = path.dirname(lockFile);
  mkdirSync(directory, { recursive: true });

  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  const payload = JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() });

  let fd: number;
  try {
    fd = openSync(lockFile, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      let ageMinutes = 0;
      try {
        ageMinutes = (Date.now() - statSync(lockFile).mtimeMs) / 60000;
      } catch {
        // Ignore stat failures and report the lock anyway.
      }
      let holder = "";
      try {
        holder = readFileSync(lockFile, "utf8").trim();
      } catch {
        // Ignore read failures.
      }
      throw new LockError(
        `Lock file exists: ${lockFile} (age ${ageMinutes.toFixed(1)} min). ` +
          `Another run is active or a previous run crashed.${holder ? ` Holder: ${holder}` : ""}`,
      );
    }
    throw error;
  }

  try {
    writeSync(fd, `${payload}\n`);
  } finally {
    closeSync(fd);
  }

  return () => {
    try {
      const current = readFileSync(lockFile, "utf8");
      if (current.includes(token)) {
        unlinkSync(lockFile);
      }
    } catch {
      // Lock already removed.
    }
  };
}
