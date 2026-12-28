#!/usr/bin/env node
// Moves a Go module's requirements to their newest eligible releases. The Go
// sibling of npm-update, gradle-update and rust-update's engines.
//
// Go's own tools do the resolving: `go list -m`, `go mod edit`, `go mod tidy`
// and `go mod graph` download modules and read them, but compile and run
// nothing, so no dependency code executes here. This file decides WHICH
// versions to ask for, and puts back whatever Go turns those into that the
// batch may not take:
//
//   - a release newer than the cooldown (dated by the checksum database's
//     append-only log, never by the commit date its author wrote)
//   - a breaking move: a new major, or a new minor at v0 outside golang.org/x
//   - anything that would move the module's own `go` or `toolchain` line
//   - a retracted release
//
// What it holds back it names in the report. check-go-update.mjs re-derives
// the same claims from a clean runner before anything is pushed.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PROXY_URL = "https://proxy.golang.org";
export const SUMDB_URL = "https://sum.golang.org";
export const INDEX_URL = "https://index.golang.org";

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

const VERSION_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(\+incompatible)?$/;

export const parseVersion = (text) => {
  const m = VERSION_RE.exec(text ?? "");
  if (m === null) return null;
  return { major: BigInt(m[1]), minor: BigInt(m[2]), patch: BigInt(m[3]), pre: m[4] ?? null };
};

// A commit rather than a release: vX.Y.Z-[pre.][0.]yyyymmddhhmmss-abcdefabcdef.
export const isPseudo = (text) => /[-.]\d{14}-[0-9a-f]{12}(?:\+incompatible)?$/.test(text);

export const isStable = (text) => {
  const v = parseVersion(text);
  return v !== null && v.pre === null;
};

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Semver precedence, pre-releases included.
export const compareVersions = (a, b) => {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === null || y === null) throw new Error(`not a Go module version: ${x === null ? a : b}`);
  const core = cmp(x.major, y.major) || cmp(x.minor, y.minor) || cmp(x.patch, y.patch);
  if (core !== 0) return core;
  if (x.pre === null || y.pre === null) return (x.pre === null ? 1 : 0) - (y.pre === null ? 1 : 0);
  const p = x.pre.split(".");
  const q = y.pre.split(".");
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const pn = /^\d+$/.test(p[i]);
    const qn = /^\d+$/.test(q[i]);
    if (pn && qn) return cmp(BigInt(p[i]), BigInt(q[i]));
    if (pn !== qn) return pn ? -1 : 1;
    return cmp(p[i], q[i]);
  }
  return cmp(p.length, q.length);
};

export const sameMajor = (a, b) => parseVersion(a).major === parseVersion(b).major;

// Whether the batch may CHOOSE to move `path` from one version to the other.
// A module path carries its major from v2 on, so a new major is a different
// path; what is left is v0, where semver lets a minor break things. The Go
// project's own golang.org/x modules are the exception: they stay at v0,
// release every change as a minor, and don't break their callers.
export const isCompatibleMove = (path, from, to) => {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (a.major !== b.major) return false;
  if (a.major > 0n || path.startsWith("golang.org/x/")) return true;
  return a.minor === b.minor && (a.minor > 0n || a.patch === b.patch);
};

// Go language/toolchain versions: "1.26", "1.26.3", "1.27rc1".
export const compareGo = (a, b) => {
  const parse = (t) => {
    const m = /^(\d+)\.(\d+)(?:\.(\d+)|(rc|beta)(\d+))?$/.exec(t);
    if (m === null) throw new Error(`not a Go version: ${t}`);
    const pre = m[4] === undefined ? 0 : m[4] === "rc" ? -1 : -2;
    return [Number(m[1]), Number(m[2]), pre, Number(m[3] ?? m[5] ?? 0)];
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

// ---------------------------------------------------------------------------
// go.mod
// ---------------------------------------------------------------------------

// Splits go.mod into its requirements and everything else. `rest` is every
// line that is not part of a require statement, which is what a batch may
// never change: module, go, toolchain, replace, exclude, retract, tool.
export const parseGoMod = (text) => {
  const requires = new Map();
  const errors = [];
  const rest = [];
  let block = null;
  let go = null;
  const addRequire = (body, line) => {
    const m = /^("?)([^\s"]+)\1\s+(v\S+?)\s*(?:\/\/\s*(.*))?$/.exec(body);
    if (m === null || parseVersion(m[3]) === null) {
      errors.push(`cannot read the requirement on line ${line}: ${body}`);
      return;
    }
    if (requires.has(m[2])) errors.push(`${m[2]} is required twice`);
    requires.set(m[2], { path: m[2], version: m[3], indirect: /^indirect\b/.test(m[4] ?? "") });
  };
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (block === "require") {
      if (line === ")") block = null;
      else if (line !== "" && !line.startsWith("//")) addRequire(line, i + 1);
      return;
    }
    if (block === null && /^require\s*\(\s*(?:\/\/.*)?$/.test(line)) {
      block = "require";
      return;
    }
    if (block === null && /^require\s/.test(line)) {
      addRequire(line.replace(/^require\s+/, ""), i + 1);
      return;
    }
    if (line === "") return;
    rest.push(line);
    if (block === null && /\(\s*(?:\/\/.*)?$/.test(line)) block = "other";
    else if (block === "other" && line === ")") block = null;
    const g = /^go\s+(\S+)/.exec(line);
    if (block === null && g !== null) go = g[1];
  });
  if (block !== null) errors.push("go.mod ends inside a block");
  return { requires, rest, go, errors };
};

// What moved between two go.mod files, by path.
export const diffRequires = (before, after) => {
  const changed = [];
  const added = [];
  const removed = [];
  for (const [path, a] of after.requires) {
    const b = before.requires.get(path);
    if (b === undefined) added.push({ path, to: a.version, indirect: a.indirect });
    else if (b.version !== a.version) {
      changed.push({ path, from: b.version, to: a.version, indirect: a.indirect });
    }
  }
  for (const [path, b] of before.requires) {
    if (!after.requires.has(path)) removed.push({ path, from: b.version, indirect: b.indirect });
  }
  return { changed, added, removed };
};

// ---------------------------------------------------------------------------
// Running Go
// ---------------------------------------------------------------------------

// One fixed environment for both jobs, so nothing on the runner or in the
// consumer's tree can point Go at another proxy or turn the checksum
// database off. No `direct`: a module the proxy doesn't serve is an error,
// not a git clone. GOTOOLCHAIN=local so resolving never downloads a newer Go.
export const GO_ENV = {
  GOENV: "off",
  GOFLAGS: "-mod=mod",
  GOWORK: "off",
  GOPROXY: PROXY_URL,
  GOSUMDB: "sum.golang.org",
  GOPRIVATE: "",
  GONOPROXY: "",
  GONOSUMDB: "",
  GOINSECURE: "",
  GOVCS: "*:off",
  GOTOOLCHAIN: "local",
};

export const goRunner = (dir, env = {}) => (args) => {
  const r = spawnSync("go", args, {
    cwd: dir,
    env: { ...process.env, ...GO_ENV, ...env },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
};

const mustGo = (go, args) => {
  const r = go(args);
  if (!r.ok) throw new Error(`go ${args.slice(0, 3).join(" ")} failed:\n${r.stderr.trim()}`);
  return r.stdout;
};

// `go list -json` prints one object after another, each closing on a line of
// its own.
export const parseJsonStream = (text) =>
  text
    .split(/^}$/m)
    .filter((s) => s.trim() !== "")
    .map((s) => JSON.parse(`${s}}`));

// The last thing Go said, without its download chatter.
export const goReason = (stderr) => {
  const lines = stderr.split("\n").filter((l) => l.trim() !== "" && !/^go: (downloading|finding|found) /.test(l));
  return (lines.slice(0, 3).join(" ").replace(/\s+/g, " ").trim() || "go mod tidy failed").slice(0, 300);
};

// ---------------------------------------------------------------------------
// The cooldown clock
// ---------------------------------------------------------------------------

export const httpsFetcher = async (url) => {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) return await res.text();
      last = new Error(`${url}: HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      last = new Error(`${url}: ${e.message}`);
    }
  }
  throw last;
};

const escapeCase = (s) => s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);

// A module version's record number in sum.golang.org's log.
export const sumdbRecord = async (path, version, fetcher) => {
  const text = await fetcher(`${SUMDB_URL}/lookup/${escapeCase(path)}@${escapeCase(version)}`);
  const id = /^(\d+)\n/.exec(text);
  if (id === null) throw new Error(`${path}@${version}: the checksum database gave no record number`);
  return Number(id[1]);
};

const inParallel = async (items, limit, fn) => {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    }),
  );
  return results;
};

const SAMPLE = 40;

// Go publishes no date for a release, only its commit's, which the author
// writes and can set to anything. The checksum database's log is append-only
// and numbered, so a release's number says when Go first saw it. To turn
// "`days` ago" into a number, take the first versions the module index lists
// after that moment: each entered the log no earlier than it entered the
// index, so the lowest of their numbers is no lower than the log stood then.
// Every record at or past it is too new. The sample is wide because an entry
// nobody had looked up is only logged by asking, at today's number.
export const cooldownClock = async ({ fetcher, days, now = new Date() }) => {
  if (days <= 0) return { tooNew: async () => false };
  const since = new Date(now.getTime() - days * 86_400_000);
  const text = await fetcher(`${INDEX_URL}/index?since=${since.toISOString()}&limit=${SAMPLE}`);
  const entries = text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l));
  if (entries.length === 0) throw new Error("the module index lists nothing since the cooldown began");
  for (const e of entries) {
    if (!(new Date(e.Timestamp) >= since)) throw new Error("the module index ignored the date it was asked for");
  }
  // A few entries can be missing from the log (a module deleted since); most can't.
  const ids = (
    await inParallel(entries, 8, async (e) => {
      try {
        return await sumdbRecord(e.Path, e.Version, fetcher);
      } catch (err) {
        console.error(`cooldown sample skipped: ${err.message}`);
        return null;
      }
    })
  ).filter((id) => id !== null);
  if (ids.length < entries.length / 2) throw new Error("too few checksum records to date the cooldown");
  const cutoff = Math.min(...ids);
  const seen = new Map();
  return {
    cutoff,
    tooNew: async (path, version) => {
      const key = `${path}@${version}`;
      if (!seen.has(key)) seen.set(key, sumdbRecord(path, version, fetcher));
      return (await seen.get(key)) >= cutoff;
    },
  };
};

// ---------------------------------------------------------------------------
// The rules, shared by the engine and the validator
// ---------------------------------------------------------------------------

// Every requirement some dependency (never the main module) states, as
// "path@version".
export const statedRequirements = (graphText) => {
  const stated = new Set();
  for (const line of graphText.split("\n")) {
    const [from, to] = line.trim().split(/\s+/);
    if (to !== undefined && from.includes("@")) stated.add(to);
  }
  return stated;
};

// What two go.mod texts show on their own.
export const textFailures = (before, after) => {
  const errors = [...before.errors.map((e) => `before: ${e}`), ...after.errors.map((e) => `after: ${e}`)];
  if (errors.length > 0) return errors;
  if (before.go !== after.go) errors.push(`needs go ${after.go}, and go.mod says ${before.go}`);
  else if (before.rest.join("\n") !== after.rest.join("\n")) {
    errors.push("changes go.mod outside its requirements");
  }
  const { changed, removed, added } = diffRequires(before, after);
  for (const c of changed) {
    if (compareVersions(c.to, c.from) <= 0) errors.push(`${c.path}: ${c.from} -> ${c.to} is not an upgrade`);
    else if (!sameMajor(c.from, c.to)) errors.push(`${c.path}: ${c.from} -> ${c.to} is a new major version`);
  }
  // What the module's own code imports can't change without its code.
  for (const r of removed) if (!r.indirect) errors.push(`${r.path}: a direct requirement was dropped`);
  for (const a of added) if (!a.indirect) errors.push(`${a.path}: a direct requirement appeared`);
  return errors;
};

// Whether each version that moved is one the batch may take. A version is
// either a choice (a compatible stable release) or what a dependency's own
// go.mod asks for: Go takes the highest version anyone requires, so an
// upgraded module can pull in a commit or a v0 minor, and there is no other
// version to pick. Either way it is past the cooldown and not retracted.
export const moveFailures = async (before, after, { go, clock }) => {
  const { changed, added } = diffRequires(before, after);
  const moves = [...changed, ...added];
  if (moves.length === 0) return [];
  const errors = [];
  const stated = statedRequirements(mustGo(go, ["mod", "graph"]));
  for (const m of moves) {
    const chosen = isStable(m.to) && (m.from === undefined || isCompatibleMove(m.path, m.from, m.to));
    if (!chosen && !stated.has(`${m.path}@${m.to}`)) {
      errors.push(`${m.path}: ${m.from ?? "nothing"} -> ${m.to} is not a compatible release, and nothing requires it`);
    }
  }
  const info = parseJsonStream(mustGo(go, ["list", "-m", "-retracted", "-json", ...moves.map((m) => `${m.path}@${m.to}`)]));
  for (const i of info) {
    if (i.Retracted !== undefined) errors.push(`${i.Path} ${i.Version}: retracted by its author`);
  }
  const fresh = await inParallel(moves, 8, async (m) => clock.tooNew(m.path, m.to));
  moves.forEach((m, i) => {
    if (fresh[i]) errors.push(`${m.path} ${m.to}: released inside the cooldown`);
  });
  return errors;
};

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const breakingReason = (from, to) =>
  sameMajor(from, to) ? "a new minor version before v1, which can break things" : "a new major version";

// The Go version a release needs. Go leaves GoVersion out both when go.mod has
// no go line and when it names a Go newer than the one running, so then the
// file itself is read.
const goVersionOf = (info) => {
  if (info.GoVersion !== undefined) return info.GoVersion;
  if (info.GoMod === undefined) throw new Error(`go list gave no go.mod for ${info.Path}@${info.Version}`);
  return parseGoMod(readFileSync(info.GoMod, "utf8")).go ?? undefined;
};

// The newest release of each module the batch may ask for, and why anything
// newer is left. `retractions` maps a path to its retracted versions, and
// `lookup` asks Go about several versions at once.
export const chooseTargets = async ({ current, listed, retractions, goLine, clock, lookup }) => {
  const targets = [];
  const held = [];
  let open = [];
  for (const req of current.requires.values()) {
    const info = listed.get(req.path);
    if (info === undefined) throw new Error(`go list said nothing about ${req.path}`);
    if (info.Error !== undefined) throw new Error(`${req.path}: ${info.Error.Err}`);
    if (info.Replace !== undefined) {
      held.push({ path: req.path, from: req.version, reason: "replaced in go.mod" });
      continue;
    }
    // A commit or a pre-release the module names itself is a decision; one
    // a dependency brought in is not.
    if (!req.indirect && !isStable(req.version)) {
      const what = isPseudo(req.version) ? "a commit" : "a pre-release";
      held.push({ path: req.path, from: req.version, reason: `go.mod pins ${what}` });
      continue;
    }
    const newer = (info.Versions ?? [])
      .filter((v) => isStable(v) && compareVersions(v, req.version) > 0)
      .sort((a, b) => compareVersions(b, a));
    // Named only when it is the newest: a later release has replaced it.
    const retracted = (retractions.get(req.path) ?? [])
      .filter((v) => isStable(v) && compareVersions(v, newer[0] ?? req.version) > 0)
      .sort((a, b) => compareVersions(b, a))[0];
    if (retracted !== undefined) {
      held.push({ path: req.path, from: req.version, to: retracted, reason: "retracted by its author" });
    }
    const usable = newer.filter((v) => isCompatibleMove(req.path, req.version, v));
    const breaking = newer.find((v) => !usable.includes(v));
    if (breaking !== undefined && (usable.length === 0 || compareVersions(breaking, usable[0]) > 0)) {
      held.push({ path: req.path, from: req.version, to: breaking, reason: breakingReason(req.version, breaking) });
    }
    if (usable.length > 0) open.push({ req, usable, skipped: null });
  }
  while (open.length > 0) {
    const WINDOW = 6;
    const asked = open.flatMap((o) => o.usable.slice(0, WINDOW).map((v) => ({ path: o.req.path, version: v })));
    const goVersions = new Map(lookup(asked).map((i) => [`${i.Path}@${i.Version}`, goVersionOf(i)]));
    const still = [];
    await inParallel(open, 8, async (o) => {
      for (const v of o.usable.slice(0, WINDOW)) {
        const key = `${o.req.path}@${v}`;
        if (!goVersions.has(key)) throw new Error(`go list said nothing about ${key}`);
        const needs = goVersions.get(key);
        let reason = null;
        if (needs !== undefined && compareGo(needs, goLine) > 0) reason = `needs Go ${needs}`;
        else if (await clock.tooNew(o.req.path, v)) reason = "released inside the cooldown";
        if (reason === null) {
          targets.push({ path: o.req.path, from: o.req.version, to: v, indirect: o.req.indirect });
          if (o.skipped !== null) held.push(o.skipped);
          return;
        }
        o.skipped ??= { path: o.req.path, from: o.req.version, to: v, reason };
      }
      o.usable = o.usable.slice(WINDOW);
      if (o.usable.length > 0) still.push(o);
      else held.push(o.skipped);
    });
    open = still;
  }
  // What the module's own code uses goes first, so when two moves can't
  // both land it is the one that does.
  targets.sort((a, b) => Number(a.indirect) - Number(b.indirect) || cmp(a.path, b.path));
  return { targets, held };
};

// Takes as many targets as work together. `attempt` tries a whole set; a set
// that fails is split until the one at fault stands alone and is held.
export const settle = async (targets, attempt) => {
  let accepted = [];
  let state = null;
  const held = [];
  const take = async (group) => {
    if (group.length === 0) return;
    const result = await attempt([...accepted, ...group]);
    if (result.ok) {
      accepted = [...accepted, ...group];
      state = result.state;
    } else if (group.length === 1) {
      const { path, from, to } = group[0];
      held.push({ path, from, to, reason: result.reason });
    } else {
      const half = Math.ceil(group.length / 2);
      await take(group.slice(0, half));
      await take(group.slice(half));
    }
  };
  await take(targets);
  return { accepted, held, state };
};

export const updateModule = async ({ dir, go, fetcher, cooldownDays, now }) => {
  const modFile = join(dir, "go.mod");
  const sumFile = join(dir, "go.sum");
  if (existsSync(join(dir, "vendor", "modules.txt"))) {
    throw new Error("this module vendors its dependencies, which the batch doesn't update");
  }
  const base = { mod: readFileSync(modFile, "utf8"), sum: readFileSync(sumFile, "utf8") };
  const write = (s) => {
    writeFileSync(modFile, s.mod);
    writeFileSync(sumFile, s.sum);
  };
  const before = parseGoMod(base.mod);
  if (before.errors.length > 0) throw new Error(before.errors.join("\n"));
  if (before.go === null) throw new Error("go.mod has no go line");
  const paths = [...before.requires.keys()];
  const empty = { changed: [], added: [], removed: [], held: [] };
  if (paths.length === 0) return empty;

  try {
    // -versions leaves out what the author retracted and go.mod excludes.
    const list = (...flags) =>
      new Map(
        parseJsonStream(mustGo(go, ["list", "-m", "-e", ...flags, "-versions", "-json", ...paths])).map((i) => [i.Path, i]),
      );
    const listed = list();
    // -retracted keeps the retracted ones, so they are what it adds.
    const retractions = new Map(
      [...list("-retracted")].map(([path, i]) => {
        const kept = new Set(listed.get(path)?.Versions ?? []);
        return [path, (i.Versions ?? []).filter((v) => !kept.has(v))];
      }),
    );
    const clock = await cooldownClock({ fetcher, days: cooldownDays, now });
    const { targets, held } = await chooseTargets({
      current: before,
      listed,
      retractions,
      goLine: before.go,
      clock,
      lookup: (wanted) =>
        parseJsonStream(mustGo(go, ["list", "-m", "-json", ...wanted.map((w) => `${w.path}@${w.version}`)])),
    });

    const result = await settle(targets, async (set) => {
      write(base);
      mustGo(go, ["mod", "edit", ...set.map((t) => `-require=${t.path}@${t.to}`)]);
      const tidy = go(["mod", "tidy"]);
      if (!tidy.ok) return { ok: false, reason: goReason(tidy.stderr) };
      const state = { mod: readFileSync(modFile, "utf8"), sum: readFileSync(sumFile, "utf8") };
      const after = parseGoMod(state.mod);
      const failures = textFailures(before, after);
      if (failures.length === 0) failures.push(...(await moveFailures(before, after, { go, clock })));
      return failures.length === 0 ? { ok: true, state } : { ok: false, reason: failures.join("; ") };
    });
    const after = result.state === null ? before : parseGoMod(result.state.mod);
    const diff = diffRequires(before, after);
    // Another module's move can drop a requirement, or carry it past what was
    // held back; then nothing is.
    const heldStill = [...held, ...result.held]
      .filter((h) => {
        const now = after.requires.get(h.path)?.version;
        if (now === undefined) return false;
        return h.to === undefined ? now === h.from : compareVersions(now, h.to) < 0;
      })
      .sort((a, b) => cmp(a.path, b.path));
    // Nothing moved: leave the files exactly as they were, however untidy.
    write(diff.changed.length === 0 ? base : result.state);
    return diff.changed.length === 0 ? { ...empty, held: heldStill } : { ...diff, held: heldStill };
  } catch (e) {
    write(base);
    throw e;
  }
};

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export const renderReport = ({ changed, added, removed, held }) => {
  const out = [];
  const section = (title, lines) => {
    if (lines.length > 0) out.push(`## ${title}`, "", ...lines, "");
  };
  const move = (c) => `- \`${c.path}\` ${c.from} → ${c.to}`;
  section("Updated", changed.filter((c) => !c.indirect).map(move));
  section("Updated indirectly", changed.filter((c) => c.indirect).map(move));
  section("Added", added.map((a) => `- \`${a.path}\` ${a.to}`));
  section("Removed", removed.map((r) => `- \`${r.path}\` ${r.from}`));
  section(
    "Held back",
    held.map((h) => {
      const versions = h.to === undefined ? h.from : `${h.from} → ${h.to}`;
      return `- \`${h.path}\` ${versions}: ${h.reason.replace(/[`<>]/g, "")}`;
    }),
  );
  return out.join("\n");
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const parseArgs = (argv) => {
  const opts = { dir: ".", cooldownDays: 5, markdown: null };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--module-dir") opts.dir = value();
    else if (flag === "--cooldown-days") opts.cooldownDays = Number(value());
    else if (flag === "--markdown") opts.markdown = value();
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!Number.isFinite(opts.cooldownDays) || opts.cooldownDays < 0) {
    throw new Error("--cooldown-days must be a non-negative number");
  }
  return opts;
};

const main = async () => {
  const { dir, cooldownDays, markdown } = parseArgs(process.argv.slice(2));
  const result = await updateModule({ dir, go: goRunner(dir), fetcher: httpsFetcher, cooldownDays });
  const report = renderReport(result);
  if (markdown !== null) writeFileSync(markdown, report);
  console.log(report || "Everything is up to date.");
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (e) {
    console.error(`::error::${e.message.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
    process.exit(1);
  }
}
