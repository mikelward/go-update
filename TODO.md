# TODO

- [ ] **Share the workflow with the siblings.** Everything after "Run the checks" is nearly
      the same file in npm-update, gradle-update, rust-update and here, so a fix is made
      four times.

## Decisions needing review

- **Indirect requirements are updated too** (2026-12-28), as `go get -u` does. Only direct
  ones would mean smaller batches, but a security fix in an indirect dependency would wait
  for every module above it to release.
- **`golang.org/x` may take a v0 minor** (2026-12-28). It releases every change as one, so
  the usual rule would freeze those modules.
- **The `go` line never moves** (2026-12-28). A module that tracks the newest Go
  (`tailscale.com` does) falls behind until a person raises it. The pull request says so.
