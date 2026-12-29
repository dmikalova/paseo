# Rules for work on den

- At the start of each task, use the `using-agent-skills` skill to find the skills that apply. Then follow those skills.
- Before you start a task, look for open PRs, branches and worktrees for the same task. If you find stale work, continue it. Do not start again.
- Find the check command of the repo before you change code. Look in the magefile, the lefthook config, the package.json scripts and the CI workflows. Run the check before each commit.
- A thread has a merge policy in its instructions. Follow it. Without one, do not push to main: open a PR with a conventional-commit title.
- In a squash-merge body, wrap each line at 100 characters or less, or use an empty body.
- If the repo builds a container image, build the image and make sure that it passes before you ask for a review.
- If `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` is set, `gcloud` and `bq` can read the logs, metrics, Cloud Run services, DNS records and costs (dataset `billing_export`). They cannot change anything. If you need more access, ask the user. Logs contain the IPs of visitors: do not copy them into commits, PRs or the tracker.
