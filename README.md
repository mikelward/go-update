# go-update

Scheduled Go dependency updates for mikelward's repositories, as a reusable GitHub Actions
workflow. The Go sibling of [npm-update](https://github.com/mikelward/npm-update),
[gradle-update](https://github.com/mikelward/gradle-update) and
[rust-update](https://github.com/mikelward/rust-update).

## What it does

On the consumer's schedule, it moves every requirement in `go.mod` to its newest eligible
release, runs the consumer's checks, and opens one pull request with auto-merge on. A batch
that needs a person (a failing check, or no auto-merge) is assigned to the repository's
owner. A new batch closes the earlier one, unless someone has pushed a fix to it.

What it takes:

- **Direct and indirect requirements**, so a fix in a dependency's dependency arrives too.
- **Stable releases** past the cooldown (5 days by default). Go publishes no release dates,
  and a commit's date is whatever its author wrote, so age comes from Go's checksum
  database, whose log is append-only: a release counts from when the log first saw it.
- **What an updated module requires**, even a commit or a new v0 minor. Go always uses the
  highest version anything asks for, so there is no other version to pick.

What it holds back, and names in the pull request:

- a new minor version before v1, except in `golang.org/x`, whose modules stay at v0 and
  don't break their callers
- v1 of a module that was at v0. From v2 on, a new major has its own module path, so it
  is a new dependency: the batch neither takes nor reports it
- a release that needs a newer Go than `go.mod`'s `go` line, or was retracted by its author
- a commit or pre-release that `go.mod` names directly, and anything under `replace`
- an update that Go can't resolve alongside the others, or that brings in something above

The `go` and `toolchain` lines never move. A module that vendors its dependencies is
refused.

## Trust model

Resolving versions runs Go's module commands (`go list -m`, `go mod edit`, `go mod tidy`,
`go mod graph`), which download and read modules but compile and run none. The consumer's
checks do run dependency code. So:

- The **update job** has a read-only token. It fingerprints `go.mod` and `go.sum` before
  the checks run, and stops if anything else in the tree changed.
- The **publish job** is a fresh runner that never runs dependency code, and the only job
  that can write. It doesn't trust what the update job says: `check-go-update.mjs` applies
  every rule above again, confirms `go.mod` is what `go mod tidy` makes of the source, and
  rebuilds `go.sum` from nothing against the checksum database.

Read the check results in the pull request as evidence, not proof.

## Using it

```yaml
name: go-update
on:
  schedule:
    - cron: '17 6 * * 3,6'   # pick your own hour and minute, off the hour
  workflow_dispatch:
permissions: {}
concurrency:
  group: go-update
  cancel-in-progress: false
jobs:
  update:
    uses: mikelward/go-update/.github/workflows/go-update.yml@main
    permissions:
      contents: write
      pull-requests: write
      actions: write
      issues: write
    secrets: inherit
```

| Input | Default | |
| --- | --- | --- |
| `module-dir` | `.` | The directory holding `go.mod` and `go.sum`. One module per call. |
| `cooldown-days` | `5` | How old a release has to be. |
| `checks` | `go vet ./...` and `go test ./...` | Commands to run there, one per line. |
| `commit-prefix` | none | Put before the commit subject and pull request title. |
| `ci-workflow` | none | A workflow to dispatch on the branch, with a `pr` input, for a consumer with no credential set up. |
| `environment` | `go-update` | Where the publish job finds its credential. |

The credential is a GitHub App's: see [`docs/GITHUB_APP.md`](docs/GITHUB_APP.md). Without
one, or once GitHub rejects it, the pull request opens as `GITHUB_TOKEN`, and its checks
wait for someone to approve them.

The consumer needs auto-merge enabled, and a ruleset that requires its checks with branches
up to date. Without that the pull request waits for a person. Checks must not leave files
in the tree, ignored ones included.

It can run beside a sibling in one repository: its branches are `deps/go-update-DATE`,
and each workflow only closes its own.

## When something fails

- **A check fails**: the pull request is titled `Update Go dependencies — CHECKS FAILING`
  and waits. Its commit is always plain `Update Go dependencies`.
- **The run fails**: it opens an issue assigned to the owner, and the next run that
  succeeds closes it.

## Testing

`node --test *.test.js`, with Go on the path. The engine's tests run the real `go` command
against a module proxy on disk.
