import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadMapping } from "../dist/mapping.js";
import {
  candidatePlatformsForCore,
  coreTarget,
  findVariant,
  imposedCoreFor,
  listVariants,
  normalizeName,
  parseSaveFileName,
  platformCanonical,
  platformTargets,
  resolveCore,
  saveSuffixes,
  titleOf,
} from "../dist/slot.js";

const mapping = loadMapping(fileURLToPath(new URL("../mapping.default.json", import.meta.url)));

test("normalizeName applies NFC and lowercase", () => {
  assert.equal(normalizeName("ÉMERAUDE"), "émeraude".normalize("NFC"));
  assert.equal(normalizeName("Game"), "game");
});

test("titleOf strips normal extensions and the PICO-8 .p8.png suffix", () => {
  assert.equal(titleOf("Pokemon Emerald.gba"), "Pokemon Emerald");
  assert.equal(titleOf("Tetris (World).gb"), "Tetris (World)");
  assert.equal(titleOf("Celeste.p8.png"), "Celeste");
  assert.equal(titleOf("a.b.sfc"), "a.b");
  assert.equal(titleOf("noext"), "noext");
  assert.equal(titleOf("/roms/gba/Pokemon Emerald.gba"), "Pokemon Emerald");
});

test("parseSaveFileName recognizes compound and simple suffixes", () => {
  assert.deepEqual(parseSaveFileName("Pokemon Emerald.srm", mapping), {
    stem: "Pokemon Emerald",
    extension: "srm",
  });
  assert.deepEqual(parseSaveFileName("Game.p8d.txt", mapping), {
    stem: "Game",
    extension: "p8d.txt",
  });
  assert.deepEqual(parseSaveFileName("mslug.fs", mapping), {
    stem: "mslug",
    extension: "fs",
  });
  assert.deepEqual(parseSaveFileName("Pokemon Emerald.rtc", mapping), {
    stem: "Pokemon Emerald",
    extension: "rtc",
  });
  assert.deepEqual(parseSaveFileName("GAME.SRM", mapping), {
    stem: "GAME",
    extension: "srm",
  });
  assert.deepEqual(parseSaveFileName("Saves/mGBA/Pokemon Emerald.srm", mapping), {
    stem: "Pokemon Emerald",
    extension: "srm",
  });
  assert.equal(parseSaveFileName("unknown.xyz", mapping), undefined);
  assert.equal(parseSaveFileName("archive.srm.bak", mapping), undefined);
  assert.equal(parseSaveFileName(".srm", mapping), undefined);
});

test("saveSuffixes includes compound suffixes and rtc", () => {
  const suffixes = saveSuffixes(mapping);
  assert.ok(suffixes.includes("p8d.txt"));
  assert.ok(suffixes.includes("srm"));
  assert.ok(suffixes.includes("rtc"));
  assert.ok(suffixes.includes("memcard"));
  assert.ok(suffixes.indexOf("p8d.txt") < suffixes.indexOf("srm"));
});

test("resolveCore and coreTarget follow aliases", () => {
  assert.equal(resolveCore(mapping, "PokeDaisy"), "mGBA");
  assert.equal(resolveCore(mapping, "mGBA"), "mGBA");
  assert.equal(resolveCore(mapping, "Nope"), undefined);

  const target = coreTarget(mapping, "PokeDaisy");
  assert.deepEqual(target, {
    core: "mGBA",
    saveExtension: "srm",
    companions: ["rtc"],
  });
});

test("platformTargets resolves per-core extensions, companions and subdirs", () => {
  const ngp = platformTargets(mapping, "ngp");
  assert.ok(ngp);
  assert.deepEqual(
    ngp.map((target) => [target.core, target.saveExtension, target.companions]),
    [
      ["Beetle NeoPop", "flash", []],
      ["RACE", "ngf", []],
    ],
  );

  const ws = platformTargets(mapping, "ws");
  assert.equal(ws?.length, 1);
  assert.equal(ws?.[0]?.core, "Beetle WonderSwan");

  const fbneo = platformTargets(mapping, "neogeo", "fbneo");
  assert.deepEqual(fbneo, [
    {
      core: "FinalBurn Neo",
      saveExtension: "fs",
      companions: ["memcard", "rtc"],
      subdir: "fbneo",
    },
  ]);

  const geolith = platformTargets(mapping, "neogeo", "geolith");
  assert.deepEqual(geolith, [
    {
      core: "Geolith",
      saveExtension: "mcr",
      companions: ["nv", "srm"],
    },
  ]);
});

test("platformTargets requires a variant for variant platforms", () => {
  assert.equal(platformTargets(mapping, "neogeo"), undefined);
  assert.deepEqual(listVariants(mapping, "neogeo"), ["fbneo", "geolith"]);
  assert.deepEqual(listVariants(mapping, "gba"), []);
});

test("platformCanonical returns canonical artifacts", () => {
  assert.deepEqual(platformCanonical(mapping, "gba"), { main: "srm", companions: ["rtc"] });
  assert.deepEqual(platformCanonical(mapping, "ngp"), { main: "flash" });
  assert.deepEqual(platformCanonical(mapping, "neogeo", "fbneo"), {
    main: "fs",
    companions: ["memcard"],
  });
});

test("candidatePlatformsForCore inverts the platform targets", () => {
  assert.deepEqual(candidatePlatformsForCore(mapping, "mGBA"), ["gba", "gb", "gbc"]);
  assert.deepEqual(candidatePlatformsForCore(mapping, "Gambatte"), ["gb", "gbc"]);
  assert.deepEqual(candidatePlatformsForCore(mapping, "FCEUmm"), ["nes"]);
  assert.deepEqual(candidatePlatformsForCore(mapping, "PokeDaisy"), ["gba", "gb", "gbc"]);
  assert.deepEqual(candidatePlatformsForCore(mapping, "FinalBurn Neo"), ["neogeo"]);
  assert.deepEqual(candidatePlatformsForCore(mapping, "RACE"), ["ngp"]);
  assert.deepEqual(candidatePlatformsForCore(mapping, "Nope"), []);
});

test("findVariant detects NEOGEO variants from ROM or core hints", () => {
  assert.equal(findVariant(mapping, "neogeo", { romExtension: "zip" }), "fbneo");
  assert.equal(findVariant(mapping, "neogeo", { romExtension: "neo" }), "geolith");
  assert.equal(findVariant(mapping, "neogeo", { coreExtension: "fs" }), "fbneo");
  assert.equal(findVariant(mapping, "neogeo", { coreExtension: "mcr" }), "geolith");
  assert.equal(findVariant(mapping, "neogeo", { coreFolder: "FinalBurn Neo" }), "fbneo");
  assert.equal(findVariant(mapping, "neogeo", { coreFolder: "Geolith" }), "geolith");
  assert.equal(findVariant(mapping, "neogeo", { coreExtension: "srm" }), undefined);
  assert.equal(findVariant(mapping, "gba", { coreExtension: "srm" }), undefined);
});

test("imposedCoreFor selects cores by ROM extension", () => {
  assert.equal(imposedCoreFor(mapping, "pce", "sgx"), "Beetle PCE");
  assert.equal(imposedCoreFor(mapping, "pce", "pce"), undefined);
  assert.equal(imposedCoreFor(mapping, "gba", "gba"), undefined);
  assert.equal(imposedCoreFor(mapping, "pce", undefined), undefined);
});
