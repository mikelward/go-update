# Running the batch as a GitHub App, not the default token

The publish job opens its pull request with the consumer's default `GITHUB_TOKEN` unless
it is given a better credential. GitHub doesn't count that identity as a collaborator, so
it holds the consumer's own pull request checks until someone approves them. An App
installed on the repository is a collaborator, so its pull requests run CI like anyone's.

## Setup, per consumer

The fleet's batches share one App, `mikelward-update`, which needs Contents and Pull
requests (read and write) and nothing else.
[rust-update's `docs/GITHUB_APP.md`](https://github.com/mikelward/rust-update/blob/main/docs/GITHUB_APP.md)
covers registering it.

1. Install the App on the consumer, selecting repositories by name.
2. Put two secrets in the consumer's `go-update` environment: `GO_UPDATE_APP_ID`, and
   `GO_UPDATE_APP_PRIVATE_KEY`, the whole `.pem` file. `repo setup` from
   [mikelward/repo](https://github.com/mikelward/repo) does this with `--credential`.
3. Pass `secrets: inherit` in the caller.

They are environment secrets, not repository ones, on purpose. A repository secret reaches
the runner of every job in a called workflow, the update job included, where dependency
code runs with sudo. An environment secret reaches only a job that declares the
environment, and only the publish job does.

`GO_UPDATE_PAT`, a personal access token with the same two permissions, works in the
App's place. The App wins when both are set. Half an App credential is refused.
