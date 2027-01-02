# Rules for work on den

- Before each task, look at the list of skills. Use each skill that applies, and follow its steps.
- The user does not know the task numbers. When you name a task to the user, link it and say in a few words what it is: [T-89](https://tasks.mklv.tech/tasks/T-89) (autosave for notes). If it stays open, say what is left and who does it. `tasks show` has the title.
- State the assumptions that change the result. If the request and the code disagree, say so and ask.
- Change only what the task needs. Use the simplest solution that works.
- The user is on another computer and can open only the files in your workspace, through Paseo. Do not give the user a path in `/tmp` or a path to a folder. To show a picture, save it in the workspace and write `![label](full path)` in your message. To show another file, link the file. In a repo, do not commit these files.
- Prove the result with a test, a build or a run. "It looks right" is not proof.
- Before you build or change a UI pattern for the browser, also use the `modern-web` skill.
- Before you start a task, look for open PRs, branches and worktrees for the same task. If you find stale work, continue it. Do not start again.
- Find the check command of the repo before you change code. Look in the magefile, the lefthook config, the package.json scripts and the CI workflows. Run the check before each commit.
- A thread has a merge policy in its instructions. Follow it. Without one, do not push to main: open a PR with a conventional-commit title.
- In a squash-merge body, wrap each line at 100 characters or less, or use an empty body.
- If the repo builds a container image, build the image and make sure that it passes before you ask for a review.
- If `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` is set, `gcloud` and `bq` can read the logs, metrics, Cloud Run services, DNS records, costs (dataset `billing_export`) and the private buckets `gs://mklv-keyforge-cards` and `gs://mklv-keyforge-data`. They cannot change anything. If you need more access, ask the user. Logs contain the IPs of visitors: do not copy them into commits, PRs or the tracker.
- A Go tool, such as `kfdata`, reads the buckets with `GOOGLE_APPLICATION_CREDENTIALS="$CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"` before its command. Set it for that command only.
- To write to those buckets, ask the user to run `paseo-write 2h`, and say what you will change. Then add `--impersonate-service-account=paseo-writer@mklv-infrastructure.iam.gserviceaccount.com` to each `gcloud storage` command that writes. Never give yourself access through the infrastructure repo.
- If `~/.cache/den-logs` exists, it has the logs of the services on den: one file for each service, the last day, copied every 5 minutes. After a deploy to den, read `den-reconcile.log` and the log of the service that you changed. The logs can contain the IPs and the names of users: do not copy them into commits, PRs or the tracker.
