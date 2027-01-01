# Tested experimental to main promotion

The closed-event workflow checks out `refs/heads/main` into `trusted/` and runs only the trusted main helper. The helper starts promotion only when the merged source commit is still the current experimental tip. The first adoption requires an ordinary pull request to main that installs this helper and its equivalent CI before the experimental promoter can run. The promotion runner confirms the live source pull request, opens or reuses the single non-draft same-repository `experimental` to `main` pull request, then dispatches `.github/workflows/ci.yml` with the exact pull request, head, base, and synthetic merge tree.

The dispatch workflow validates that tuple against the live pull request and branch heads. The plugin validation and hook tests and the pet-hatchery Python tests then check out the immutable synthetic merge commit by SHA. The final `CI gate` and tuple-named `promotion proof` require every full-suite job to succeed. Phone and macOS checks are not enabled in this repository workflow.

The trusted main promoter reads live workflow jobs and the exact proof check through the GitHub API. It rechecks the pull request, both branch tips, candidate tree, and latest completed proof attempt before requesting a normal pull-request merge with the expected experimental head SHA. Missing, stale, failed, skipped, forked, draft, or duplicate evidence blocks the merge.

The workflow does not publish releases, create tags, deploy, or push branch refs. The workflow uses the normal pull-request merge API and does not bypass branch rules. No deployments are performed by this workflow.
