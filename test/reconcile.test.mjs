import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { emptyState, loadState } from "../dist/state.js";
import { makeEnv } from "../support/env.mjs";

const T0 = new Date("2026-01-01T00:00:00.000Z");

function text(buffer) {
  return buffer.toString("utf8");
}

test("platform save fans out to all Slot target cores", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Pokemon Emerald.srm"), "save1");

  const { summary } = env.run(emptyState(), { now: T0 });

  assert.equal(text(env.read(env.slotPath("mGBA", "Pokemon Emerald.srm"))), "save1");
  assert.equal(text(env.read(env.slotPath("gpSP", "Pokemon Emerald.srm"))), "save1");
  assert.ok(summary.counts.copied + summary.counts.repaired >= 2);

  const persisted = loadState(env.load().config.state.file);
  const entry = persisted.saves["gba|pokemon emerald|default"];
  assert.ok(entry);
  assert.deepEqual(entry.artifacts.main.slotTargets.sort(), ["gpSP", "mGBA"]);
  assert.equal(entry.artifacts.main.platformPresent, true);
  assert.equal(entry.artifacts.main.slotPresent, true);

  // Second run is a no-op.
  const second = env.run(loadState(env.load().config.state.file), { now: T0 });
  assert.equal(second.summary.counts.copied, 0);
  assert.equal(second.summary.counts.repaired, 0);
  assert.equal(second.summary.counts.conflicts, 0);
  assert.equal(second.summary.counts.quarantined, 0);
  assert.equal(second.summary.counts.deleted, 0);
});

test("Slot save copies to platform and other target cores", () => {
  const env = makeEnv(["gba"]);
  env.write(env.slotPath("gpSP", "Tetris.srm"), "slotsave");

  const { state } = env.run(emptyState(), { now: T0 });

  assert.equal(
    text(env.read(path.join(env.platformDir("gba"), "Tetris.srm"))),
    "slotsave",
  );
  assert.equal(text(env.read(env.slotPath("mGBA", "Tetris.srm"))), "slotsave");
  assert.equal(text(env.read(env.slotPath("gpSP", "Tetris.srm"))), "slotsave");

  const entry = state.saves["gba|tetris|default"];
  assert.ok(entry);
  assert.deepEqual(entry.artifacts.main.slotTargets.sort(), ["gpSP", "mGBA"]);

  // A second run stays quiet, including the learned mGBA attribution.
  const second = env.run(state, { now: T0 });
  assert.equal(second.summary.counts.copied, 0);
  assert.equal(second.summary.counts.repaired, 0);
  assert.deepEqual(second.summary.unresolved, []);
});

test("bootstrap conflict prefers the platform side and quarantines the loser", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "platform");
  env.write(env.slotPath("gpSP", "Foo.srm"), "slot");

  const { summary } = env.run(emptyState(), { now: T0, trigger: "bootstrap" });

  assert.equal(summary.counts.conflicts, 1);
  assert.equal(text(env.read(path.join(env.platformDir("gba"), "Foo.srm"))), "platform");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.srm"))), "platform");
  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.srm"))), "platform");

  const { config } = env.load();
  const conflictsRoot = path.join(config.state.stagingDir, "conflicts");
  const files = env.findFiles(conflictsRoot);
  assert.ok(files.some((file) => file.endsWith("manifest.json")));
  assert.ok(
    files.some(
      (file) =>
        file.endsWith(".srm") &&
        text(env.read(path.join(conflictsRoot, file))) === "slot",
    ),
  );
});

test("both sides changed differently: platform wins, loser quarantined", () => {
  const env = makeEnv(["gba"]);
  const platformFile = path.join(env.platformDir("gba"), "Foo.srm");
  env.write(platformFile, "base");

  const first = env.run(emptyState(), { now: T0 });
  assert.ok(first.state.saves["gba|foo|default"]);

  env.write(platformFile, "platform-new");
  env.write(env.slotPath("gpSP", "Foo.srm"), "slot-new");

  const second = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(second.summary.counts.conflicts, 1);
  assert.equal(text(env.read(platformFile)), "platform-new");
  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.srm"))), "platform-new");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.srm"))), "platform-new");

  const { config } = env.load();
  const conflictsRoot = path.join(config.state.stagingDir, "conflicts");
  const files = env.findFiles(conflictsRoot);
  assert.ok(
    files.some(
      (file) =>
        file.endsWith(".srm") &&
        text(env.read(path.join(conflictsRoot, file))) === "slot-new",
    ),
  );
});

test("deleting a platform save propagates after grace", () => {
  const env = makeEnv(["gba"]);
  const platformFile = path.join(env.platformDir("gba"), "Foo.srm");
  env.write(platformFile, "base");

  const first = env.run(emptyState(), { now: T0 });
  const platformState = first.state;
  assert.ok(platformState.saves["gba|foo|default"]);

  // Simulate deletion on the platform side.
  unlinkSync(platformFile);

  const pendingRun = env.run(platformState, { now: new Date(T0.getTime() + 1000) });
  assert.equal(pendingRun.summary.counts.deleted, 0);
  assert.ok(pendingRun.state.pendingDeletions["gba|foo|default"]);
  assert.ok(env.exists(env.slotPath("mGBA", "Foo.srm")));
  assert.ok(env.exists(env.slotPath("gpSP", "Foo.srm")));

  const confirmRun = env.run(loadState(env.load().config.state.file), {
    now: new Date(T0.getTime() + 62_000),
  });
  assert.equal(confirmRun.summary.counts.deleted, 2);
  assert.equal(env.exists(env.slotPath("mGBA", "Foo.srm")), false);
  assert.equal(env.exists(env.slotPath("gpSP", "Foo.srm")), false);
  assert.equal(loadState(env.load().config.state.file).saves["gba|foo|default"], undefined);

  const { config } = env.load();
  const deletedRoot = path.join(config.state.stagingDir, "deleted");
  const files = env.findFiles(deletedRoot);
  assert.ok(files.some((file) => file.endsWith(".srm")));
});

test("deleting one Slot core copy deletes the whole save after grace", () => {
  const env = makeEnv(["gba"]);
  const platformFile = path.join(env.platformDir("gba"), "Bar.srm");
  env.write(platformFile, "base");
  const first = env.run(emptyState(), { now: T0 });

  unlinkSync(env.slotPath("gpSP", "Bar.srm"));

  const pendingRun = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(pendingRun.summary.counts.deleted, 0);
  assert.ok(pendingRun.state.pendingDeletions["gba|bar|default"]);

  const confirmRun = env.run(loadState(env.load().config.state.file), {
    now: new Date(T0.getTime() + 62_000),
  });
  assert.equal(confirmRun.summary.counts.deleted, 2);
  assert.equal(env.exists(platformFile), false);
  assert.equal(env.exists(env.slotPath("mGBA", "Bar.srm")), false);
});

test("dry-run writes neither trees nor state", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "base");
  const { config } = env.load();

  const result = env.run(emptyState(), { now: T0, dryRun: true });

  assert.ok(result.summary.counts.copied + result.summary.counts.repaired > 0);
  assert.equal(env.exists(env.slotPath("mGBA", "Foo.srm")), false);
  assert.equal(env.exists(config.state.file), false);
});

test("NGP extension translation between cores and canonical platform file", () => {
  const env = makeEnv(["ngp"]);
  env.write(env.slotPath("RACE", "foo.ngf"), "ngpdata");

  env.run(emptyState(), { now: T0 });

  assert.equal(
    text(env.read(path.join(env.platformDir("ngp"), "foo.flash"))),
    "ngpdata",
  );
  assert.equal(text(env.read(env.slotPath("Beetle NeoPop", "foo.flash"))), "ngpdata");
  assert.equal(text(env.read(env.slotPath("RACE", "foo.ngf"))), "ngpdata");
});

test("NEOGEO FinalBurn Neo subfolder and memcard companion", () => {
  const env = makeEnv(["neogeo"]);
  const neogeoDir = env.platformDir("neogeo");
  env.write(path.join(neogeoDir, "mslug.fs"), "fsdata");
  env.write(path.join(neogeoDir, "mslug.memcard"), "carddata");

  env.run(emptyState(), { now: T0 });

  assert.equal(
    text(env.read(env.slotPath("FinalBurn Neo", "fbneo", "mslug.fs"))),
    "fsdata",
  );
  assert.equal(
    text(env.read(env.slotPath("FinalBurn Neo", "fbneo", "mslug.memcard"))),
    "carddata",
  );
});

test("prefer-slot conflict lets the Slot side win", () => {
  const env = makeEnv(["gba"]);
  const configPath = path.join(env.root, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.policy.conflict = "prefer-slot";
  env.write(configPath, JSON.stringify(config, null, 2));

  const platformFile = path.join(env.platformDir("gba"), "Foo.srm");
  env.write(platformFile, "base");
  const first = env.run(emptyState(), { now: T0 });

  env.write(platformFile, "platform-new");
  env.write(env.slotPath("gpSP", "Foo.srm"), "slot-new");

  const second = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(second.summary.counts.conflicts, 1);
  assert.equal(text(env.read(platformFile)), "slot-new");
  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.srm"))), "slot-new");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.srm"))), "slot-new");
});

test("a deletion is cancelled if the file returns during the grace window", () => {
  const env = makeEnv(["gba"]);
  const platformFile = path.join(env.platformDir("gba"), "Foo.srm");
  env.write(platformFile, "base");
  const first = env.run(emptyState(), { now: T0 });

  unlinkSync(platformFile);
  const pendingRun = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.ok(pendingRun.state.pendingDeletions["gba|foo|default"]);

  env.write(platformFile, "base");
  const cancelledRun = env.run(
    loadState(env.load().config.state.file),
    { now: new Date(T0.getTime() + 2000) },
  );
  assert.equal(cancelledRun.summary.counts.deleted, 0);
  assert.equal(cancelledRun.state.pendingDeletions["gba|foo|default"], undefined);
  assert.equal(env.exists(env.slotPath("mGBA", "Foo.srm")), true);
  assert.equal(env.exists(env.slotPath("gpSP", "Foo.srm")), true);
});

test("accepted .sav alias converges to the canonical platform file", () => {
  const env = makeEnv(["gba"]);
  const mappingPath = path.join(env.root, "mapping.json");
  const mapping = JSON.parse(readFileSync(mappingPath, "utf8"));
  mapping.platforms.gba.acceptedExtensions = ["sav"];
  mapping.platforms.gba.folderAliases = ["GBA"];
  env.write(mappingPath, JSON.stringify(mapping, null, 2));

  const platformDir = env.platformDir("gba");
  env.write(path.join(platformDir, "Foo.sav"), "savdata");

  env.run(emptyState(), { now: T0 });

  assert.equal(text(env.read(path.join(platformDir, "Foo.srm"))), "savdata");
  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.srm"))), "savdata");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.srm"))), "savdata");
  assert.equal(env.exists(path.join(platformDir, "Foo.sav")), false);
});

test("adding a target core fills it without disturbing existing copies", () => {
  const env = makeEnv(["gba"]);
  const platformDir = env.platformDir("gba");
  env.write(path.join(platformDir, "Foo.srm"), "data");
  const first = env.run(emptyState(), { now: T0 });

  const mappingPath = path.join(env.root, "mapping.json");
  const mapping = JSON.parse(readFileSync(mappingPath, "utf8"));
  mapping.coreSaveFolders.NewCore = { saveExtension: "srm", companions: ["rtc"] };
  mapping.platforms.gba.targets.push("NewCore");
  env.write(mappingPath, JSON.stringify(mapping, null, 2));

  const second = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(text(env.read(env.slotPath("NewCore", "Foo.srm"))), "data");
  assert.ok(second.summary.counts.repaired >= 1);
  const entry = loadState(env.load().config.state.file).saves["gba|foo|default"];
  assert.ok(entry?.artifacts.main.slotTargets.includes("NewCore"));
});

test("a platform .rtc companion fans out to cores that support it", () => {
  const env = makeEnv(["gba"]);
  const platformDir = env.platformDir("gba");
  env.write(path.join(platformDir, "Foo.srm"), "savedata");
  env.write(path.join(platformDir, "Foo.rtc"), "clockdata");

  env.run(emptyState(), { now: T0 });

  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.rtc"))), "clockdata");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.rtc"))), "clockdata");
});

test("deleting a .rtc companion propagates without touching the main save", () => {
  const env = makeEnv(["gba"]);
  const platformDir = env.platformDir("gba");
  const mainFile = path.join(platformDir, "Foo.srm");
  const rtcFile = path.join(platformDir, "Foo.rtc");
  env.write(mainFile, "maindata");
  env.write(rtcFile, "clockdata");

  const first = env.run(emptyState(), { now: T0 });
  assert.ok(env.exists(env.slotPath("mGBA", "Foo.rtc")));
  assert.ok(env.exists(env.slotPath("gpSP", "Foo.rtc")));

  unlinkSync(rtcFile);
  const pendingRun = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(pendingRun.summary.counts.deleted, 0);
  assert.ok(pendingRun.state.pendingDeletions["gba|foo|default|rtc"]);
  assert.ok(env.exists(env.slotPath("mGBA", "Foo.rtc")));

  const confirmRun = env.run(loadState(env.load().config.state.file), {
    now: new Date(T0.getTime() + 62_000),
  });
  assert.equal(confirmRun.summary.counts.deleted, 2);
  assert.equal(env.exists(env.slotPath("mGBA", "Foo.rtc")), false);
  assert.equal(env.exists(env.slotPath("gpSP", "Foo.rtc")), false);
  assert.equal(text(env.read(mainFile)), "maindata");
  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.srm"))), "maindata");

  const saved = loadState(env.load().config.state.file);
  const entry = saved.saves["gba|foo|default"];
  assert.ok(entry?.artifacts.main);
  assert.equal(entry?.artifacts.rtc, undefined);
});

test("deleting one Slot .rtc copy deletes the companion everywhere but keeps main", () => {
  const env = makeEnv(["gba"]);
  const platformDir = env.platformDir("gba");
  const mainFile = path.join(platformDir, "Foo.srm");
  const rtcFile = path.join(platformDir, "Foo.rtc");
  env.write(mainFile, "maindata");
  env.write(rtcFile, "clockdata");
  const first = env.run(emptyState(), { now: T0 });

  unlinkSync(env.slotPath("gpSP", "Foo.rtc"));
  const pendingRun = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(pendingRun.summary.counts.deleted, 0);
  assert.ok(pendingRun.state.pendingDeletions["gba|foo|default|rtc"]);

  const confirmRun = env.run(loadState(env.load().config.state.file), {
    now: new Date(T0.getTime() + 62_000),
  });
  assert.equal(confirmRun.summary.counts.deleted, 2);
  assert.equal(env.exists(rtcFile), false);
  assert.equal(env.exists(env.slotPath("mGBA", "Foo.rtc")), false);
  assert.equal(env.exists(env.slotPath("gpSP", "Foo.rtc")), false);
  assert.equal(text(env.read(mainFile)), "maindata");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.srm"))), "maindata");
});

test("differing duplicate platform files are a conflict", () => {
  const env = makeEnv(["gba"]);
  const mappingPath = path.join(env.root, "mapping.json");
  const mapping = JSON.parse(readFileSync(mappingPath, "utf8"));
  mapping.platforms.gba.acceptedExtensions = ["sav"];
  env.write(mappingPath, JSON.stringify(mapping, null, 2));

  const platformDir = env.platformDir("gba");
  env.write(path.join(platformDir, "Foo.srm"), "canonical");
  env.write(path.join(platformDir, "Foo.sav"), "other");

  const result = env.run(emptyState(), { now: T0 });
  assert.equal(result.summary.counts.conflicts, 1);
  assert.equal(text(env.read(path.join(platformDir, "Foo.srm"))), "canonical");
  assert.equal(env.exists(path.join(platformDir, "Foo.sav")), false);
  assert.equal(text(env.read(env.slotPath("mGBA", "Foo.srm"))), "canonical");
  assert.equal(text(env.read(env.slotPath("gpSP", "Foo.srm"))), "canonical");

  const { config } = env.load();
  const conflictsRoot = path.join(config.state.stagingDir, "conflicts");
  const files = env.findFiles(conflictsRoot);
  assert.ok(
    files.some(
      (file) =>
        file.endsWith(".sav") &&
        text(env.read(path.join(conflictsRoot, file))) === "other",
    ),
  );
});

test("equal duplicate platform files converge without a conflict", () => {
  const env = makeEnv(["gba"]);
  const mappingPath = path.join(env.root, "mapping.json");
  const mapping = JSON.parse(readFileSync(mappingPath, "utf8"));
  mapping.platforms.gba.acceptedExtensions = ["sav"];
  env.write(mappingPath, JSON.stringify(mapping, null, 2));

  const platformDir = env.platformDir("gba");
  env.write(path.join(platformDir, "Foo.srm"), "same");
  env.write(path.join(platformDir, "Foo.sav"), "same");

  const result = env.run(emptyState(), { now: T0 });
  assert.equal(result.summary.counts.conflicts, 0);
  assert.equal(env.exists(path.join(platformDir, "Foo.sav")), false);
  assert.equal(text(env.read(path.join(platformDir, "Foo.srm"))), "same");
  assert.ok(result.summary.counts.quarantined >= 1);
});

test("layout change freeze blocks deletion propagation", () => {
  const env = makeEnv(["gba"]);
  const platformDir = env.platformDir("gba");
  const names = ["Alpha", "Beta", "Gamma"];
  for (const name of names) {
    env.write(path.join(platformDir, `${name}.srm`), `data-${name}`);
  }
  const first = env.run(emptyState(), { now: T0 });
  assert.equal(Object.keys(first.state.saves).length, 3);

  // Move all Slot files to a flat layout at the root of the Slot tree.
  for (const name of names) {
    for (const core of ["mGBA", "gpSP"]) {
      unlinkSync(env.slotPath(core, `${name}.srm`));
    }
    env.write(path.join(env.slotRoot, `${name}.srm`), `data-${name}`);
  }

  const frozen = env.run(first.state, { now: new Date(T0.getTime() + 1000) });
  assert.equal(frozen.summary.layoutFrozen, true);
  assert.equal(frozen.summary.counts.deleted, 0);
  assert.ok(frozen.summary.warnings.some((warning) => warning.includes("layout")));
  for (const name of names) {
    assert.equal(env.exists(path.join(platformDir, `${name}.srm`)), true);
    assert.equal(env.exists(path.join(env.slotRoot, `${name}.srm`)), true);
  }
  const { config } = env.load();
  assert.deepEqual(
    env.findFiles(path.join(config.state.stagingDir, "deleted")),
    [],
  );
});

test("recognized Syncthing conflict files are quarantined and removed", () => {
  const env = makeEnv(["gba"]);
  const conflictFile = env.slotPath(
    "gpSP",
    "Foo.sync-conflict-20260101-000000-ABC.srm",
  );
  env.write(conflictFile, "conflict");

  const { summary } = env.run(emptyState(), { now: T0 });

  assert.ok(summary.counts.quarantined >= 1);
  assert.equal(env.exists(conflictFile), false);
  const { config } = env.load();
  const conflictsRoot = path.join(config.state.stagingDir, "conflicts");
  const files = env.findFiles(conflictsRoot);
  assert.ok(
    files.some(
      (file) =>
        file.includes("syncthing-") &&
        text(env.read(path.join(conflictsRoot, file))) === "conflict",
    ),
  );
});
