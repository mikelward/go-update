#!/usr/bin/env node
// Validates a batch from the publish job, a runner that has executed no
// dependency code. Everything the update job said about go.mod and go.sum, it
// said on a machine where the updated modules' own tests then ran, so the
// claim that gates the push is derived again here:
//
//   - only requirements moved, all of them up, none to a new major
//   - each version is a compatible release or one a dependency requires, is
//     past the cooldown, and isn't retracted
//   - go.mod is what `go mod tidy` makes of this source tree, and go.sum is
//     rebuilt from nothing, so every checksum in it is one Go's checksum
//     database vouches for rather than one the artifact brought along
//
// Go downloads and reads modules for that; it compiles and runs none.

import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  cooldownClock,
  diffRequires,
  goReason,
  goRunner,
  httpsFetcher,
  moveFailures,
  parseArgs,
  parseGoMod,
  textFailures,
} from "./update-module.mjs";

export const checkUpdate = async ({ dir, baseMod, go, fetcher, cooldownDays, now }) => {
  const modFile = join(dir, "go.mod");
  const sumFile = join(dir, "go.sum");
  const mod = readFileSync(modFile, "utf8");
  const sum = readFileSync(sumFile, "utf8");
  const before = parseGoMod(baseMod);
  const after = parseGoMod(mod);
  const diff = diffRequires(before, after);
  const errors = textFailures(before, after);
  if (errors.length > 0) return { errors, diff };
  // The workflow only publishes when something moved.
  if (diff.changed.length === 0) return { errors: ["no requirement moved, so there is nothing to publish"], diff };

  try {
    rmSync(sumFile);
    const tidy = go(["mod", "tidy"]);
    if (!tidy.ok) return { errors: [`go mod tidy refused the batch: ${goReason(tidy.stderr)}`], diff };
    if (readFileSync(modFile, "utf8") !== mod) errors.push("go.mod is not what go mod tidy produces");
    if (readFileSync(sumFile, "utf8") !== sum) {
      errors.push("go.sum is not what go mod tidy produces from the checksum database");
    }
    if (errors.length > 0) return { errors, diff };
    const clock = await cooldownClock({ fetcher, days: cooldownDays, now });
    errors.push(...(await moveFailures(before, after, { go, clock })));
    return { errors, diff };
  } finally {
    writeFileSync(modFile, mod);
    writeFileSync(sumFile, sum);
  }
};

const main = async () => {
  const { dir, cooldownDays } = parseArgs(process.argv.slice(2));
  const baseMod = execFileSync("git", ["show", "HEAD:./go.mod"], { cwd: dir, encoding: "utf8" });
  const { errors, diff } = await checkUpdate({
    dir,
    baseMod,
    go: goRunner(dir),
    fetcher: httpsFetcher,
    cooldownDays,
  });
  if (errors.length > 0) {
    for (const e of errors) console.error(`::error::${e.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
    process.exit(1);
  }
  for (const c of diff.changed) console.log(`${c.path}: ${c.from} -> ${c.to}`);
  for (const a of diff.added) console.log(`${a.path}: added at ${a.to}`);
  for (const r of diff.removed) console.log(`${r.path}: removed (was ${r.from})`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
