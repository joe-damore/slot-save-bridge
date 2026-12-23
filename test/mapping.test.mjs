import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadMapping, MappingError, parseMapping } from "../dist/mapping.js";

const defaultMappingPath = fileURLToPath(new URL("../mapping.default.json", import.meta.url));

function validMapping() {
  return JSON.parse(readFileSync(defaultMappingPath, "utf8"));
}

function issuesFrom(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof MappingError, `expected MappingError, got ${error}`);
    return error.issues;
  }
  assert.fail("expected MappingError");
}

test("loads the default mapping", () => {
  const mapping = loadMapping(defaultMappingPath);
  assert.equal(mapping.version, 1);
  assert.ok(mapping.platforms.gba);
  assert.ok(mapping.platforms.neogeo.variants?.fbneo);
  assert.equal(mapping.coreSaveFolders["mGBA"].saveExtension, "srm");
});

test("rejects unknown target core", () => {
  const mapping = validMapping();
  mapping.platforms.gba.targets.push("NoSuchCore");
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("unknown core 'NoSuchCore'")));
});

test("rejects alias core as a target", () => {
  const mapping = validMapping();
  mapping.platforms.gba.targets.push("PokeDaisy");
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("alias core 'PokeDaisy' cannot be a target")));
});

test("rejects platform missing targets and canonical", () => {
  const mapping = validMapping();
  delete mapping.platforms.gba.targets;
  delete mapping.platforms.gba.canonical;
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("platforms.gba: targets are required")));
  assert.ok(issues.some((issue) => issue.includes("platforms.gba: canonical is required")));
});

test("rejects mixing variants with top-level targets", () => {
  const mapping = validMapping();
  mapping.platforms.neogeo.targets = ["FinalBurn Neo"];
  mapping.platforms.neogeo.canonical = { main: "fs" };
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("not both")));
});

test("rejects extensions with a leading dot", () => {
  const mapping = validMapping();
  mapping.platforms.gba.canonical.main = ".srm";
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("must not start with a dot")));
});

test("rejects unknown fields", () => {
  const mapping = validMapping();
  mapping.unexpected = true;
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("Unrecognized key")));
});

test("rejects alias cycles and missing alias targets", () => {
  const mapping = validMapping();
  mapping.coreSaveFolders.A = { aliasOf: "B" };
  mapping.coreSaveFolders.B = { aliasOf: "A" };
  mapping.coreSaveFolders.C = { aliasOf: "Missing" };
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("coreSaveFolders.A")));
  assert.ok(issues.some((issue) => issue.includes("coreSaveFolders.C")));
});

test("rejects imposed core not in targets", () => {
  const mapping = validMapping();
  mapping.platforms.pce.imposedCore = [{ romExtensions: ["sgx"], core: "FCEUmm" }];
  const issues = issuesFrom(() => parseMapping(mapping));
  assert.ok(issues.some((issue) => issue.includes("is not in targets")));
});

test("loadMapping reports missing and malformed files with path", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "slots-save-bridge-"));
  const missing = path.join(dir, "missing.json");
  assert.throws(
    () => loadMapping(missing),
    (error) => error instanceof MappingError && error.message.includes(missing),
  );

  const malformed = path.join(dir, "bad.json");
  writeFileSync(malformed, "{ not json", "utf8");
  assert.throws(
    () => loadMapping(malformed),
    (error) => error instanceof MappingError && error.message.includes(malformed),
  );
});
