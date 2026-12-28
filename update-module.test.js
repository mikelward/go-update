// The engine and the validator, run through the real `go` command against a
// module proxy on disk. Only the checksum database and the module index are
// faked, through the injected fetcher.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { checkUpdate } from "./check-go-update.mjs";
import {
  compareGo,
  compareVersions,
  cooldownClock,
  goRunner,
  isCompatibleMove,
  isPseudo,
  isStable,
  parseArgs,
  parseGoMod,
  renderReport,
  updateModule,
} from "./update-module.mjs";

const scratch = mkdtempSync(join(tmpdir(), "go-update-engine-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// An uncompressed zip, which is all a module proxy needs to serve.
const zip = (files) => {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name);
    const data = Buffer.from(text);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(n.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, n, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, tail, n]));
    locals.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(central.length, 4);
  end.writeUInt16LE(central.length, 6);
  end.writeUInt32LE(dir.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, dir, Buffer.from("PK\x05\x06", "latin1"), end]);
};

const FRESH = 2000;
const CUTOFF = 1000;
let worlds = 0;

// `modules` maps "path@version" to { requires, go, retract, fresh, code }.
// Each module's package imports what it requires, so `go mod tidy` keeps it.
const world = ({ modules, main }) => {
  const root = join(scratch, `w${worlds++}`);
  const versions = new Map();
  const pkgOf = (path) => path.split("/").pop().replace(/[^a-z]/g, "");
  const imports = (reqs) => Object.keys(reqs).map((p) => `import _ "${p}"\n`).join("");
  const goMod = (path, { requires = {}, go = "1.21", extra = "" }) =>
    `module ${path}\n\ngo ${go}\n${extra}` +
    Object.entries(requires).map(([p, v]) => `require ${p} ${v}\n`).join("");
  for (const [key, m] of Object.entries(modules)) {
    const [path, version] = key.split("@");
    const at = join(root, "proxy", path, "@v");
    mkdirSync(at, { recursive: true });
    if (!isPseudo(version)) versions.set(path, [...(versions.get(path) ?? []), version]);
    const mod = goMod(path, { ...m, extra: m.retract ? `retract ${m.retract}\n` : "" });
    writeFileSync(join(at, `${version}.mod`), mod);
    writeFileSync(join(at, `${version}.info`), JSON.stringify({ Version: version, Time: "2020-01-01T00:00:00Z" }));
    writeFileSync(
      join(at, `${version}.zip`),
      zip({
        [`${path}@${version}/go.mod`]: mod,
        [`${path}@${version}/a.go`]: `package ${pkgOf(path)}\n\n${imports(m.requires ?? {})}`,
      }),
    );
  }
  for (const key of Object.keys(modules)) {
    const path = key.split("@")[0];
    writeFileSync(join(root, "proxy", path, "@v", "list"), (versions.get(path) ?? []).join("\n"));
  }
  const dir = join(root, "main");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "go.mod"), goMod("example.com/main", main));
  writeFileSync(join(dir, "go.sum"), "");
  writeFileSync(join(dir, "main.go"), `package main\n\n${imports(main.requires)}\nfunc main() {}\n`);
  const go = goRunner(dir, {
    GOPROXY: `file://${join(root, "proxy")}`,
    GOSUMDB: "off",
    GOMODCACHE: join(root, "cache"),
    GOFLAGS: "-mod=mod -modcacherw",
  });
  const tidy = go(["mod", "tidy"]);
  assert.ok(tidy.ok, tidy.stderr);

  const fetcher = async (url) => {
    if (url.includes("/index?")) {
      return `${JSON.stringify({ Path: "example.com/marker", Version: "v1.0.0", Timestamp: "2026-01-10T00:00:00Z" })}\n`;
    }
    const key = url.split("/lookup/")[1];
    if (key === "example.com/marker@v1.0.0") return `${CUTOFF}\n`;
    return `${modules[key]?.fresh ? FRESH : 10}\n`;
  };
  const read = (f) => readFileSync(join(dir, f), "utf8");
  const baseMod = read("go.mod");
  const opts = { dir, go, fetcher, cooldownDays: 5, now: new Date("2026-01-12T00:00:00Z") };
  return {
    dir,
    go,
    read,
    baseMod,
    write: (f, text) => writeFileSync(join(dir, f), text),
    update: (over = {}) => updateModule({ ...opts, ...over }),
    check: (over = {}) => checkUpdate({ ...opts, baseMod, ...over }),
    versions: () => Object.fromEntries([...parseGoMod(read("go.mod")).requires].map(([p, r]) => [p, r.version])),
  };
};

const A = "example.com/alpha";
const B = "example.com/beta";
const C = "example.com/gamma";
const PSEUDO1 = "v0.0.0-20240101000000-aaaaaaaaaaaa";
const PSEUDO2 = "v0.0.0-20250101000000-bbbbbbbbbbbb";

// ---------------------------------------------------------------------------
// Versions and go.mod
// ---------------------------------------------------------------------------

test("versions order by semver, pre-releases and commits included", () => {
  const sorted = ["v0.0.0-20240101000000-aaaaaaaaaaaa", "v0.9.0", "v1.0.0-rc.2", "v1.0.0-rc.10", "v1.0.0", "v1.2.0", "v1.10.0"];
  assert.deepEqual([...sorted].reverse().sort(compareVersions), sorted);
  assert.throws(() => compareVersions("1.0", "v1.0.0"), /not a Go module version/);
});

test("a commit and a pre-release are not stable releases", () => {
  assert.ok(isStable("v1.2.3") && isStable("v2.0.0+incompatible"));
  assert.ok(!isStable("v1.2.3-rc.1") && !isStable(PSEUDO1) && !isStable("latest"));
  assert.ok(isPseudo(PSEUDO1) && isPseudo("v1.7.3-0.20250113171957-fbb4dce95f42") && !isPseudo("v1.7.3-rc.1"));
});

test("a minor is breaking before v1, except in golang.org/x", () => {
  assert.ok(isCompatibleMove(A, "v1.2.0", "v1.9.0"));
  assert.ok(isCompatibleMove(A, "v0.2.0", "v0.2.9"));
  assert.ok(!isCompatibleMove(A, "v0.2.0", "v0.3.0"));
  assert.ok(!isCompatibleMove(A, "v0.0.1", "v0.0.2"));
  assert.ok(isCompatibleMove("golang.org/x/net", "v0.2.0", "v0.3.0"));
  assert.ok(!isCompatibleMove("golang.org/x/net", "v0.2.0", "v1.0.0"));
  assert.ok(!isCompatibleMove("golang.org/xavier/net", "v0.2.0", "v0.3.0"));
});

test("Go versions compare by number, with a release candidate before its release", () => {
  assert.ok(compareGo("1.27.4", "1.26.0") > 0);
  assert.ok(compareGo("1.9", "1.21") < 0);
  assert.ok(compareGo("1.27rc1", "1.27") < 0);
  assert.equal(compareGo("1.26", "1.26.0"), 0);
});

test("go.mod splits into its requirements and everything else", () => {
  const mod = parseGoMod(
    `module m\n\ngo 1.21\n\nrequire ${A} v1.0.0\n\nrequire (\n\t${B} v0.1.0 // indirect\n\t// a note\n)\n\nreplace (\n\t${C} => ../c\n)\n`,
  );
  assert.deepEqual(mod.errors, []);
  assert.equal(mod.go, "1.21");
  assert.deepEqual([...mod.requires.values()], [
    { path: A, version: "v1.0.0", indirect: false },
    { path: B, version: "v0.1.0", indirect: true },
  ]);
  assert.deepEqual(mod.rest, ["module m", "go 1.21", "replace (", `${C} => ../c`, ")"]);
  assert.notDeepEqual(parseGoMod("require nonsense\n").errors, []);
  assert.notDeepEqual(parseGoMod("require (\n").errors, []);
});

test("bad arguments are refused", () => {
  assert.throws(() => parseArgs(["--cooldown-days", "soon"]), /non-negative/);
  assert.throws(() => parseArgs(["--cooldown-days", "-1"]), /non-negative/);
  assert.throws(() => parseArgs(["--module-dir"]), /needs a value/);
  assert.throws(() => parseArgs(["--what"]), /unknown argument/);
});

// ---------------------------------------------------------------------------
// The cooldown clock
// ---------------------------------------------------------------------------

test("a release is dated by its place in the checksum log, against the lowest sampled number", async () => {
  const asked = [];
  const clock = await cooldownClock({
    days: 5,
    now: new Date("2026-01-15T00:00:00Z"),
    fetcher: async (url) => {
      asked.push(url);
      if (url.includes("/index?")) {
        // The first was logged only because this asked, so its number is today's.
        return ["one", "two"].map((p) => JSON.stringify({ Path: p, Version: "v1.0.0", Timestamp: "2026-01-10T00:00:01Z" })).join("\n");
      }
      return { "one@v1.0.0": "9000\n", "two@v1.0.0": "500\n", "a/!big@v1.0.0": "499\n", "b@v1.0.0": "500\n" }[url.split("/lookup/")[1]];
    },
  });
  assert.match(asked[0], /since=2026-01-10T00:00:00\.000Z/);
  assert.equal(clock.cutoff, 500);
  assert.equal(await clock.tooNew("a/Big", "v1.0.0"), false);
  assert.equal(await clock.tooNew("b", "v1.0.0"), true);
});

test("a cooldown that can't be dated stops the run", async () => {
  const at = (body, lookup = async () => "5\n") => cooldownClock({ days: 5, fetcher: async (u) => (u.includes("/index?") ? body : lookup(u)) });
  await assert.rejects(at(""), /lists nothing/);
  await assert.rejects(at('{"Path":"a","Version":"v1.0.0","Timestamp":"2019-04-10T00:00:00Z"}'), /ignored the date/);
  const now = JSON.stringify({ Path: "a", Version: "v1.0.0", Timestamp: new Date().toISOString() });
  await assert.rejects(at(now, async () => { throw new Error("404"); }), /too few/);
});

test("a cooldown of zero asks nobody", async () => {
  const clock = await cooldownClock({ days: 0, fetcher: () => assert.fail("asked") });
  assert.equal(await clock.tooNew(A, "v1.0.0"), false);
});

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

test("a batch moves every requirement to its newest release and passes its own check", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0" } },
    modules: {
      [`${A}@v1.0.0`]: { requires: { [B]: "v1.0.0" } },
      [`${A}@v1.2.0`]: { requires: { [B]: "v1.0.0" } },
      [`${A}@v1.10.0`]: { requires: { [B]: "v1.0.0" } },
      [`${A}@v1.11.0-rc.1`]: {},
      [`${B}@v1.0.0`]: {},
      [`${B}@v1.0.5`]: {},
    },
  });
  const result = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.10.0", [B]: "v1.0.5" });
  assert.deepEqual(result.held, []);
  assert.match(w.read("go.sum"), /alpha v1\.10\.0 h1:/);
  assert.deepEqual((await w.check()).errors, []);
  assert.match(renderReport(result), /## Updated\n\n- `example\.com\/alpha` v1\.0\.0 → v1\.10\.0\n\n## Updated indirectly/);
});

test("a module that is up to date keeps its files byte for byte", async () => {
  const w = world({ main: { requires: { [A]: "v1.0.0" } }, modules: { [`${A}@v1.0.0`]: {} } });
  w.write("go.sum", `${w.read("go.sum")}${B} v1.0.0 h1:${"A".repeat(43)}=\n`);
  const untidy = w.read("go.sum");
  assert.deepEqual((await w.update()).changed, []);
  assert.equal(w.read("go.mod"), w.baseMod);
  assert.equal(w.read("go.sum"), untidy);
});

test("a release inside the cooldown is passed over for the newest one outside it", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0" } },
    modules: { [`${A}@v1.0.0`]: {}, [`${A}@v1.1.0`]: {}, [`${A}@v1.2.0`]: { fresh: true } },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.1.0" });
  assert.deepEqual(held.map((h) => [h.to, h.reason]), [["v1.2.0", "released inside the cooldown"]]);
});

test("a release that needs a newer Go is passed over, and the go line stays put", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0" }, go: "1.21" },
    modules: { [`${A}@v1.0.0`]: {}, [`${A}@v1.1.0`]: { go: "1.21" }, [`${A}@v1.2.0`]: { go: "1.22" } },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.1.0" });
  assert.match(w.read("go.mod"), /^go 1\.21$/m);
  assert.deepEqual(held.map((h) => h.reason), ["needs Go 1.22"]);
});

test("a release that needs a newer Go than the one running is passed over too", async () => {
  // Go says nothing about the version such a release needs, only where its
  // go.mod is.
  const w = world({
    main: { requires: { [A]: "v1.0.0" } },
    modules: { [`${A}@v1.0.0`]: {}, [`${A}@v1.1.0`]: {}, [`${A}@v1.2.0`]: { go: "1.999" } },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.1.0" });
  assert.deepEqual(held.map((h) => h.reason), ["needs Go 1.999"]);
});

test("a breaking release is named, never taken", async () => {
  const w = world({
    main: { requires: { [A]: "v0.1.0", [B]: "v0.4.0" } },
    modules: { [`${A}@v0.1.0`]: {}, [`${A}@v0.1.3`]: {}, [`${A}@v0.2.0`]: {}, [`${B}@v0.4.0`]: {}, [`${B}@v1.0.0`]: {} },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v0.1.3", [B]: "v0.4.0" });
  assert.deepEqual(held.map((h) => [h.path, h.to]), [[A, "v0.2.0"], [B, "v1.0.0"]]);
  assert.match(held[1].reason, /new major/);
});

test("a retracted release is never taken", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0" } },
    modules: { [`${A}@v1.0.0`]: {}, [`${A}@v1.1.0`]: {}, [`${A}@v1.1.1`]: { retract: "[v1.1.0, v1.1.1]" } },
  });
  await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.0.0" });
});

test("a retracted release is named unless something newer replaced it", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0", [B]: "v1.0.0", [C]: "v1.0.0" } },
    modules: {
      [`${A}@v1.0.0`]: {},
      [`${A}@v1.1.0`]: { retract: "v1.1.0" },
      [`${B}@v1.0.0`]: {},
      [`${B}@v1.1.0`]: {},
      [`${B}@v1.2.0`]: { retract: "v1.2.0" },
      [`${C}@v1.0.0`]: {},
      [`${C}@v1.1.0`]: {},
      [`${C}@v1.2.0`]: { retract: "v1.1.0" },
    },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.0.0", [B]: "v1.1.0", [C]: "v1.2.0" });
  assert.deepEqual(held, [
    { path: A, from: "v1.0.0", to: "v1.1.0", reason: "retracted by its author" },
    { path: B, from: "v1.0.0", to: "v1.2.0", reason: "retracted by its author" },
  ]);
});

test("a commit go.mod names itself stays, and one a dependency asks for moves with it", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0", [C]: PSEUDO1 } },
    modules: {
      [`${A}@v1.0.0`]: { requires: { [B]: PSEUDO1 } },
      [`${A}@v1.1.0`]: { requires: { [B]: PSEUDO2 } },
      [`${B}@${PSEUDO1}`]: {},
      [`${B}@${PSEUDO2}`]: {},
      [`${C}@${PSEUDO1}`]: {},
    },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.1.0", [B]: PSEUDO2, [C]: PSEUDO1 });
  assert.deepEqual(held.map((h) => [h.path, h.reason]), [[C, "go.mod pins a commit"]]);
  assert.deepEqual((await w.check()).errors, []);
});

test("an upgrade that drags in something too new is held, and the rest still land", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0", [C]: "v1.0.0" } },
    modules: {
      [`${A}@v1.0.0`]: { requires: { [B]: "v1.0.0" } },
      [`${A}@v1.1.0`]: { requires: { [B]: "v1.1.0" } },
      [`${B}@v1.0.0`]: {},
      [`${B}@v1.1.0`]: { fresh: true },
      [`${C}@v1.0.0`]: {},
      [`${C}@v1.1.0`]: {},
    },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.0.0", [B]: "v1.0.0", [C]: "v1.1.0" });
  assert.match(held.find((h) => h.path === A).reason, /beta v1\.1\.0: released inside the cooldown/);
});

test("an upgrade Go can't resolve is held, and the rest still land", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0", [C]: "v1.0.0" } },
    modules: {
      [`${A}@v1.0.0`]: {},
      [`${A}@v1.1.0`]: { requires: { "example.com/missing": "v1.0.0" } },
      [`${C}@v1.0.0`]: {},
      [`${C}@v1.1.0`]: {},
    },
  });
  const { held } = await w.update();
  assert.deepEqual(w.versions(), { [A]: "v1.0.0", [C]: "v1.1.0" });
  assert.match(held[0].reason, /missing/);
});

test("a replaced module is left alone and named", async () => {
  const w = world({
    main: { requires: { [A]: "v1.0.0" }, extra: `replace ${A} => ${A} v1.0.0\n` },
    modules: { [`${A}@v1.0.0`]: {}, [`${A}@v1.1.0`]: {} },
  });
  const { held } = await w.update();
  assert.equal(w.read("go.mod"), w.baseMod);
  assert.deepEqual(held.map((h) => h.reason), ["replaced in go.mod"]);
});

test("a run that fails puts the files back", async () => {
  const w = world({ main: { requires: { [A]: "v1.0.0" } }, modules: { [`${A}@v1.0.0`]: {}, [`${A}@v1.1.0`]: {} } });
  const fetcher = async () => { throw new Error("the log is down"); };
  await assert.rejects(w.update({ fetcher }), /the log is down/);
  assert.equal(w.read("go.mod"), w.baseMod);
});

test("a vendored module is refused", async () => {
  const w = world({ main: { requires: { [A]: "v1.0.0" } }, modules: { [`${A}@v1.0.0`]: {} } });
  mkdirSync(join(w.dir, "vendor"));
  w.write("vendor/modules.txt", "");
  await assert.rejects(w.update(), /vendors/);
});

// ---------------------------------------------------------------------------
// The validator, against batches the engine would not have made
// ---------------------------------------------------------------------------

const batch = () =>
  world({
    main: { requires: { [A]: "v1.0.0" } },
    modules: {
      [`${A}@v1.0.0`]: { requires: { [B]: "v0.1.0" } },
      [`${A}@v1.1.0`]: { requires: { [B]: "v0.1.0" } },
      [`${A}@v1.2.0`]: { requires: { [B]: "v0.1.0" }, fresh: true },
      [`${A}@v1.3.0`]: { requires: { [B]: "v0.1.0" }, retract: "v1.3.0" },
      [`${B}@v0.1.0`]: {},
      [`${B}@v0.2.0`]: {},
      [`${C}@v1.0.0`]: {},
    },
  });

const forge = (w, ...requires) => {
  const r = w.go(["mod", "edit", ...requires.map((x) => `-require=${x}`)]);
  assert.ok(r.ok, r.stderr);
  assert.ok(w.go(["mod", "tidy"]).ok);
};

test("the check refuses a forged version, whatever is wrong with it", async () => {
  for (const [version, why] of [
    [`${A}@v1.2.0`, /inside the cooldown/],
    [`${A}@v1.3.0`, /retracted/],
    [`${B}@v0.2.0`, /nothing requires it/],
  ]) {
    const w = batch();
    forge(w, version);
    assert.match((await w.check()).errors.join("\n"), why);
  }
});

test("the check refuses a checksum the database doesn't vouch for", async () => {
  const w = batch();
  await w.update();
  assert.deepEqual((await w.check()).errors, []);
  const forged = w.read("go.sum").replace(/(alpha v1\.1\.0 h1:)./, (_, p) => `${p}!`);
  w.write("go.sum", forged);
  assert.match((await w.check()).errors.join("\n"), /go\.sum is not what/);
  assert.equal(w.read("go.sum"), forged, "the check must leave the files as it found them");
});

test("the check refuses a go.mod tidying would change", async () => {
  const w = batch();
  await w.update();
  w.write("go.mod", `${w.read("go.mod")}\nrequire ${C} v1.0.0 // indirect\n`);
  assert.match((await w.check()).errors.join("\n"), /go\.mod is not what/);
});

test("the check refuses anything but an upgraded requirement", async () => {
  const edit = async (change) => {
    const w = batch();
    await w.update();
    w.write("go.mod", change(w.read("go.mod"), w));
    return (await w.check()).errors.join("\n");
  };
  assert.match(await edit((t) => `${t}\nreplace ${A} => example.com/evil v1.0.0\n`), /outside its requirements/);
  assert.match(await edit((t) => t.replace("go 1.21", "go 1.22")), /needs go 1\.22/);
  assert.match(await edit((t) => t.replace(/alpha v1\.1\.0/, "alpha v0.9.0")), /not an upgrade/);
  assert.match(await edit((t) => t.replace(/.*alpha v1\.1\.0.*\n/, "")), /direct requirement was dropped/);
  assert.match(await edit((t, w) => w.baseMod), /nothing to publish/);
});
