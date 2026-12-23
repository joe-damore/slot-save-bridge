import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../dist/config.js";
import { loadMapping } from "../dist/mapping.js";
import {
  loadOrBuildRomIndex,
  romIndexCachePath,
} from "../dist/rom-index.js";
import { defaultMappingPath } from "../support/env.mjs";

test("ROM index is cached and invalidated when a ROM directory changes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "slots-save-bridge-rom-"));
  const romsBase = path.join(root, "roms");
  const gbaDir = path.join(romsBase, "gba");
  mkdirSync(gbaDir, { recursive: true });
  writeFileSync(path.join(gbaDir, "Alpha.gba"), "a");
  mkdirSync(path.join(gbaDir, "Nested"), { recursive: true });
  writeFileSync(path.join(gbaDir, "Nested", "Nested Game.gba"), "n");
  writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      trees: {
        slot: { root: "slot/Saves" },
        platforms: { gba: { dir: "platforms/gba" } },
      },
      mappingFile: "mapping.json",
      roms: { base: "roms", cacheMinutes: 10 },
      state: { dir: "state" },
    }),
  );

  const config = loadConfig(path.join(root, "config.json"));
  const mapping = loadMapping(defaultMappingPath);
  const t0 = new Date("2026-01-01T00:00:00.000Z");

  const first = loadOrBuildRomIndex(config, mapping, { now: t0 });
  assert.equal(first.platforms.get("gba")?.get("alpha"), "gba");
  assert.equal(first.platforms.get("gba")?.has("alpha"), true);
  assert.equal(first.platforms.get("gba")?.get("nested game"), "gba");

  const cachePath = romIndexCachePath(config);
  const cacheFirst = JSON.parse(readFileSync(cachePath, "utf8"));
  assert.equal(cacheFirst.version, 1);
  assert.equal(cacheFirst.builtAt, t0.toISOString());

  // Same directory mtime and within cacheMinutes returns cached data.
  const second = loadOrBuildRomIndex(config, mapping, {
    now: new Date(t0.getTime() + 60_000),
  });
  assert.equal(second.platforms.get("gba")?.has("alpha"), true);

  // Adding a ROM changes the directory mtime, so the cache is rebuilt.
  writeFileSync(path.join(gbaDir, "Beta.gba"), "b");
  const third = loadOrBuildRomIndex(config, mapping, {
    now: new Date(t0.getTime() + 120_000),
  });
  assert.equal(third.platforms.get("gba")?.has("alpha"), true);
  assert.equal(third.platforms.get("gba")?.has("beta"), true);
});
