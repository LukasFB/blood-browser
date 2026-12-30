# Blood Browser fork workflow

`origin` is the LukasFB/blood-browser fork. `upstream` is
context-dot-dev/blood-browser.

## Daily work and builds

- Use `develop` for day-to-day work, integration, Bloodplay builds, benchmarks
  and end-to-end tests. Check the current branch and worktree before editing.
  Leave unrelated local changes intact.
- Keep the fork's `main` at the same commit as `upstream/main`. Update it by
  fast-forward when syncing. If it has diverged, inspect the fork-only commits
  before changing it. Never discard work to make the branches match.
- Keep this file and other fork-only changes on `develop`. Target `develop`
  for pull requests within the fork.

## Features for upstream

1. Fetch `upstream/main` and start a focused feature or fix branch from that
   commit. If the work started on `develop`, cherry-pick only the relevant
   commits onto the clean branch.
2. Test the change independently. Review `git diff upstream/main...HEAD` for
   unrelated changes, including these fork instructions.
3. Integrate the feature branch into `develop` and test the combined build.
   Keep integration fixes on `develop`. Never merge `develop` back into the
   feature branch.
4. For an upstream PR, use the same focused branch as the source and
   `context-dot-dev/blood-browser`'s `main` as the target. Keep the source
   branch available while the PR is open.

## Rebase on the latest remote

Treat this request as a rebase of `develop` onto freshly fetched
`upstream/main`, including all fork changes still needed by Bloodplay.

1. Fetch both remotes. Check that the `develop` worktree is clean. If
   `origin/develop` exists, record its tip and account for any remote changes
   before rebasing.
2. On `develop`, run `git -c rebase.updateRefs=false rebase upstream/main`.
   Leave branches backing open PRs untouched. Check for changes already
   accepted upstream, including squash merges, before resolving conflicts.
3. Verify that `upstream/main` is an ancestor of `develop`. Review the
   remaining fork diff, rebuild from `develop`, and run the relevant tests
   following [CONTRIBUTING.md](CONTRIBUTING.md).
4. When publishing rewritten history, use an explicit lease pinned to the
   recorded `origin/develop` commit. If the remote has moved, inspect the new
   commits before retrying. Never push `develop` to `main`.
