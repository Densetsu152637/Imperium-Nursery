## Summary

<!-- What this pull request does, in two or three short sentences. -->

## Linked issue

Fixes #

<!-- Put the number of the issue this PR closes after "Fixes #". Bugs are tracked as issues, not roadmap nodes. Delete the line if no issue applies. -->

## Kind

<!-- Tick one box and delete the other. Release-train policy:
Node PR into the current release/<version> train: before merge into the train, the fast checks must be green (the Python unit tests and the pet validator, see Validation).
Train PR into main: the full suite must be green on the train head (see Validation). -->

- [ ] Node PR into the current `release/<version>` train
- [ ] Train PR into `main`

## Changes

<!-- One bullet per change. -->

## Validation

<!-- Release-train policy.
Hosted CI does not run on a node PR into a `release/<version>` train or on a branch push; it runs on the train PR, or a PR straight to `main`.
Node PR into the current release/<version> train: before merge into the train, the fast checks must be green, run locally. In this repository they are `python -m unittest discover -s plugins/pet-hatchery/tests` and `python plugins/pet-hatchery/tools/validate_pet.py pets/pixel-clawd`.
Train PR into main: the full suite must be green on the train head. In this repository it is the two fast checks above plus the TypeScript tests in `plugins/imperium-nursery/hooks/*.test.ts` (run by hand; no test runner is pinned in this repository).
List each check that ran and its result. -->

<!-- Checks not run, and why: name each one and the reason. -->

## Risk and rollback

<!-- What could break, and how to undo this change (revert commit, config switch, or data step). -->

## Checklist

- [ ] Base is the current `release/<version>` train branch for a node PR, or `main` for a train PR
- [ ] Affected docs are updated, or the PR says why none need it
- [ ] No secrets, tokens, keys or private paths are in the diff or the description
- [ ] If this is a security PR, the description names the OS coverage it needs and the result on each
