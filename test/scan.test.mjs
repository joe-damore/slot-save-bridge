import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { scanTrees } from "../dist/scan.js";
import { makeEnv } from "../support/env.mjs";

test("scanTrees applies skip rules and recognizes conflicts", () => {
  const env = makeEnv(["gba", "neogeo"]);
  const { config, mapping } = env.load();

  const gbaDir = env.platformDir("gba");
  env.write(path.join(gbaDir, "Good.srm"), "good");
  env.write(path.join(gbaDir, "Bad.partial"), "bad");
  env.write(path.join(gbaDir, "Temp.tmp"), "temp");
  env.write(path.join(gbaDir, ".hidden.srm"), "hidden");
  env.write(path.join(gbaDir, "~backup.srm"), "backup");
  env.write(path.join(gbaDir, "Old.sync-conflict-20260101-000000-ABC.srm"), "conflict");
  env.write(path.join(gbaDir, ".backups", "Nested.srm"), "nested");

  env.write(env.slotPath("gpSP", "Good.srm"), "good");
  env.write(env.slotPath("gpSP", "Bad.partial"), "bad");
  env.write(env.slotPath("FinalBurn Neo", "fbneo", "mslug.fs"), "fs");
  env.write(env.slotPath("FinalBurn Neo", "fbneo", "mslug.memcard"), "memcard");
  env.write(env.slotPath("FinalBurn Neo", ".backups", "Nested.fs"), "nested");
  env.write(env.slotPath("gpSP", "Conflict.sync-conflict-20260101-000000-ABC.srm"), "conflict");

  const scan = scanTrees(config, mapping);

  assert.deepEqual(
    scan.platformFiles.map((entry) => path.basename(entry.path)).sort(),
    ["Good.srm"],
  );
  assert.deepEqual(
    scan.slotFiles.map((entry) => path.relative(env.slotRoot, entry.path)).sort(),
    ["FinalBurn Neo/fbneo/mslug.fs", "FinalBurn Neo/fbneo/mslug.memcard", "gpSP/Good.srm"],
  );
  const fbneo = scan.slotFiles.find((entry) => entry.fileName === "mslug.fs");
  assert.equal(fbneo?.coreFolder, "FinalBurn Neo");
  assert.equal(fbneo?.subfolder, "fbneo");
  assert.equal(fbneo?.stem, "mslug");
  assert.equal(fbneo?.extension, "fs");
  assert.deepEqual(
    scan.syncthingConflictFiles.map((entry) => path.basename(entry)).sort(),
    [
      "Conflict.sync-conflict-20260101-000000-ABC.srm",
      "Old.sync-conflict-20260101-000000-ABC.srm",
    ],
  );
});
