import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { defaultMappingPath, makeEnv } from "../support/env.mjs";

const distIndex = path.join(path.dirname(defaultMappingPath), "dist", "index.js");

function cli(args, options = {}) {
  const result = spawnSync(process.execPath, [distIndex, ...args], {
    encoding: "utf8",
    ...options,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function configPath(env) {
  return path.join(env.root, "config.json");
}

function readJson(text) {
  return JSON.parse(text);
}

test("CLI bootstrap and once work end to end", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");

  const dry = cli(["--config", configPath(env), "bootstrap", "--dry-run"]);
  assert.equal(dry.status, 0);
  const drySummary = readJson(dry.stdout);
  assert.equal(drySummary.layoutFrozen, false);
  assert.ok(drySummary.counts.copied + drySummary.counts.repaired > 0);
  assert.equal(env.exists(path.join(env.root, "state", "state.json")), false);
  assert.ok(dry.stderr.includes("\"event\":\"write_planned\""));

  const boot = cli(["--config", configPath(env), "bootstrap"]);
  assert.equal(boot.status, 0);
  assert.equal(readJson(boot.stdout).layoutFrozen, false);
  assert.equal(env.exists(env.slotPath("mGBA", "Foo.srm")), true);

  const once = cli(["--config", configPath(env), "once"]);
  assert.equal(once.status, 0);
  const summary = readJson(once.stdout);
  assert.equal(summary.counts.copied, 0);
  assert.equal(summary.counts.repaired, 0);
});

test("CLI logging options filter and format output", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");

  const pretty = cli([
    "--config",
    configPath(env),
    "--log-format",
    "pretty",
    "bootstrap",
    "--dry-run",
  ]);
  assert.equal(pretty.status, 0);
  assert.match(pretty.stderr, /INFO event=write_planned/);

  const quiet = cli([
    "--config",
    configPath(env),
    "--log-level",
    "error",
    "bootstrap",
    "--dry-run",
  ]);
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stderr.includes("write_planned"), false);
});

test("CLI exit codes: missing config, missing state, lock, guard", () => {
  const env = makeEnv(["gba"]);

  const missingConfigArg = cli(["once"]);
  assert.equal(missingConfigArg.status, 1);
  assert.ok(missingConfigArg.stderr.includes("--config"));

  const missingState = cli(["--config", configPath(env), "once"]);
  assert.equal(missingState.status, 3);
  assert.ok(missingState.stderr.includes("State file does not exist"));

  const cp = configPath(env);
  const cfg = JSON.parse(readFileSync(cp, "utf8"));
  cfg.trees.slot.guards = ["slot/.stfolder"];
  env.write(cp, JSON.stringify(cfg, null, 2));
  const guardMissing = cli(["--config", cp, "bootstrap", "--dry-run"]);
  assert.equal(guardMissing.status, 2);
  assert.ok(guardMissing.stderr.includes("Slot guard is missing"));
});

test("CLI lock contention returns exit code 2", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");
  assert.equal(cli(["--config", configPath(env), "bootstrap"]).status, 0);

  env.write(path.join(env.root, "state", "lock"), "held");
  const locked = cli(["--config", configPath(env), "once"]);
  assert.equal(locked.status, 2);
  assert.ok(locked.stderr.includes("Lock file exists"));
});

test("CLI validate, status, and print-default-mapping", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");

  const validate = cli(["--config", configPath(env), "validate"]);
  assert.equal(validate.status, 0);
  assert.equal(readJson(validate.stdout).ok, true);

  assert.equal(cli(["--config", configPath(env), "bootstrap"]).status, 0);

  const status = cli(["--config", configPath(env), "status"]);
  assert.equal(status.status, 0);
  const statusData = readJson(status.stdout);
  assert.equal(statusData.saves, 1);
  assert.ok(statusData.artifacts >= 1);
  assert.equal(statusData.pendingDeletions, 0);

  const defaultMapping = cli(["print-default-mapping"]);
  assert.equal(defaultMapping.status, 0);
  const parsed = readJson(defaultMapping.stdout);
  assert.equal(parsed.version, 1);
  assert.ok(parsed.platforms.gba);
});

test("CLI corrupt state and bootstrap reset-state", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");
  assert.equal(cli(["--config", configPath(env), "bootstrap"]).status, 0);

  const again = cli(["--config", configPath(env), "bootstrap"]);
  assert.equal(again.status, 2);
  assert.ok(again.stderr.includes("already exists"));

  env.write(path.join(env.root, "state", "state.json"), "{ broken");
  const corrupt = cli(["--config", configPath(env), "once"]);
  assert.equal(corrupt.status, 3);
  assert.ok(corrupt.stderr.includes("Cannot parse state file"));

  const reset = cli(["--config", configPath(env), "bootstrap", "--reset-state"]);
  assert.equal(reset.status, 0);
  const stateFiles = readdirSync(path.join(env.root, "state"));
  assert.ok(stateFiles.some((name) => name.includes("bootstrap-backup")));
});

test("CLI per-save errors exit nonzero", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");
  mkdirSync(env.slotPath("mGBA", "Foo.srm"), { recursive: true });

  const result = cli(["--config", configPath(env), "bootstrap"]);
  assert.equal(result.status, 1);
  const summary = readJson(result.stdout);
  assert.ok(summary.counts.errors > 0);
});

test("CLI incomplete scan exits nonzero", () => {
  const env = makeEnv(["gba"]);
  env.write(path.join(env.platformDir("gba"), "Foo.srm"), "data");
  assert.equal(cli(["--config", configPath(env), "bootstrap"]).status, 0);

  env.write(env.slotPath("gpSP", "Foo.srm"), "");
  const result = cli(["--config", configPath(env), "once"]);
  assert.equal(result.status, 1);
  const summary = readJson(result.stdout);
  assert.equal(summary.incompleteScan, true);
  assert.ok(summary.counts.errors > 0);
});

test("CLI layout freeze exits with code 2 and reports warning", () => {
  const env = makeEnv(["gba"]);
  const platformDir = env.platformDir("gba");
  const names = ["Alpha", "Beta", "Gamma"];
  for (const name of names) {
    env.write(path.join(platformDir, `${name}.srm`), `data-${name}`);
  }
  assert.equal(cli(["--config", configPath(env), "bootstrap"]).status, 0);

  for (const name of names) {
    for (const core of ["mGBA", "gpSP"]) {
      unlinkSync(env.slotPath(core, `${name}.srm`));
    }
    env.write(path.join(env.slotRoot, `${name}.srm`), `data-${name}`);
  }

  const frozen = cli(["--config", configPath(env), "once"]);
  assert.equal(frozen.status, 2);
  const summary = readJson(frozen.stdout);
  assert.equal(summary.layoutFrozen, true);
  assert.ok(frozen.stderr.includes("layout_change_freeze"));
});
