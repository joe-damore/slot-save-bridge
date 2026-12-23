import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConfigError, loadConfig, validateConfigWithMapping } from "../dist/config.js";
import { loadMapping } from "../dist/mapping.js";
import { defaultMappingPath } from "../support/env.mjs";

function writeConfig(data) {
  const dir = mkdtempSync(path.join(tmpdir(), "slots-save-bridge-config-"));
  const file = path.join(dir, "config.json");
  writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  return { dir, file };
}

test("loadConfig resolves paths against config dir and state dir with defaults", () => {
  const { dir, file } = writeConfig({
    trees: {
      slot: { root: "../slot/Saves", guards: ["../slot/.stfolder"] },
      platforms: {
        gba: { dir: "../saves/gba" },
      },
    },
    mappingFile: "mapping.json",
    roms: {
      base: "../roms",
      dirsByPlatform: { gb: ["../gb-roms"] },
      cacheMinutes: 5,
    },
    state: { dir: "state" },
  });

  const config = loadConfig(file);
  assert.equal(config.configDir, dir);
  assert.equal(config.trees.slot.root, path.resolve(dir, "../slot/Saves"));
  assert.deepEqual(config.trees.slot.guards, [path.resolve(dir, "../slot/.stfolder")]);
  assert.equal(config.trees.platforms.gba.dir, path.resolve(dir, "../saves/gba"));
  assert.deepEqual(config.trees.platforms.gba.guards, []);
  assert.equal(config.mappingFile, path.join(dir, "mapping.json"));
  assert.equal(config.roms.base, path.resolve(dir, "../roms"));
  assert.deepEqual(config.roms.dirsByPlatform.gb, [path.resolve(dir, "../gb-roms")]);
  assert.equal(config.roms.cacheMinutes, 5);
  assert.equal(config.state.dir, path.join(dir, "state"));
  assert.equal(config.state.file, path.join(dir, "state", "state.json"));
  assert.equal(config.state.lockFile, path.join(dir, "state", "lock"));
  assert.equal(config.state.stagingDir, path.join(dir, "state", "staging"));
  assert.equal(config.state.overridesFile, path.join(dir, "state", "overrides.json"));
  assert.equal(config.policy.conflict, "prefer-platform");
  assert.equal(config.policy.enableDeletions, true);
  assert.equal(config.policy.deletionGraceSeconds, 60);
  assert.equal(config.policy.quarantineSyncthingConflicts, true);
  assert.equal(config.policy.maxSaveBytes, 16 * 1024 * 1024);
});

test("rejects staging inside a tree", () => {
  const { file } = writeConfig({
    trees: {
      slot: { root: "../slot/Saves" },
      platforms: { gba: { dir: "../saves/gba" } },
    },
    state: { dir: ".", stagingDir: "../slot/Saves/staging" },
  });
  assert.throws(
    () => loadConfig(file),
    (error) =>
      error instanceof ConfigError &&
      error.issues.some((issue) => issue.includes("state.stagingDir")),
  );
});

test("rejects unknown config fields", () => {
  const { file } = writeConfig({
    trees: {
      slot: { root: "../slot/Saves" },
      platforms: { gba: { dir: "../saves/gba" } },
    },
    unexpected: true,
  });
  assert.throws(
    () => loadConfig(file),
    (error) => error instanceof ConfigError && error.message.includes("Unrecognized key"),
  );
});

test("validateConfigWithMapping rejects unknown platform keys", () => {
  const { file } = writeConfig({
    trees: {
      slot: { root: "../slot/Saves" },
      platforms: { nope: { dir: "../saves/nope" } },
    },
  });
  const config = loadConfig(file);
  const mapping = loadMapping(defaultMappingPath);
  assert.throws(
    () => validateConfigWithMapping(config, mapping),
    (error) =>
      error instanceof ConfigError &&
      error.issues.some((issue) => issue.includes("trees.platforms.nope")),
  );
});
