import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { loadMapping } from "../dist/mapping.js";
import { reconcileOnce } from "../dist/reconcile.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const defaultMappingPath = path.join(repoRoot, "mapping.default.json");

export function makeEnv(platforms = ["gba", "ngp", "neogeo"]) {
  const root = mkdtempSync(path.join(tmpdir(), "slots-save-bridge-"));
  const slotRoot = path.join(root, "slot", "Saves");
  mkdirSync(slotRoot, { recursive: true });

  const platformTrees = {};
  for (const platform of platforms) {
    const dir = path.join(root, "platforms", platform);
    mkdirSync(dir, { recursive: true });
    platformTrees[platform] = { dir: `platforms/${platform}` };
  }

  cpSync(defaultMappingPath, path.join(root, "mapping.json"));
  const config = {
    trees: {
      slot: { root: "slot/Saves" },
      platforms: platformTrees,
    },
    mappingFile: "mapping.json",
    state: { dir: "state" },
    policy: {
      enableDeletions: true,
      deletionGraceSeconds: 60,
    },
  };
  writeFileSync(path.join(root, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");

  return {
    root,
    slotRoot,
    platformDir(platform) {
      return path.join(root, "platforms", platform);
    },
    slotPath(core, ...parts) {
      return path.join(slotRoot, core, ...parts);
    },
    write(filePath, data) {
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, data);
    },
    read(filePath) {
      return readFileSync(filePath);
    },
    exists(filePath) {
      return existsSync(filePath);
    },
    load() {
      return {
        config: loadConfig(path.join(root, "config.json")),
        mapping: loadMapping(path.join(root, "mapping.json")),
      };
    },
    run(state, options = {}) {
      const { config, mapping } = this.load();
      return reconcileOnce({
        config,
        mapping,
        state,
        dryRun: options.dryRun === true,
        now: options.now,
        trigger: options.trigger,
        log: options.log,
        beforeWriteCheck: options.beforeWriteCheck,
      });
    },
    findFiles(directory) {
      const results = [];
      if (!existsSync(directory)) {
        return results;
      }
      const walk = (current) => {
        for (const entry of readdirSync(current)) {
          const full = path.join(current, entry);
          if (statSync(full).isDirectory()) {
            walk(full);
          } else {
            results.push(path.relative(directory, full));
          }
        }
      };
      walk(directory);
      return results.sort();
    },
  };
}
