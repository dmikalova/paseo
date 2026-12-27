# Claude API credit and usage limits

Status: built. Part 2 option B and Part 1 option A are in the code. The key is not set.

To turn the credit on, put the key in `DM_ANTHROPIC_API_KEY` in `secrets/paseo.sops.json`.

Known gap: an empty credit balance does not fall back to the plan. The task goes to **Needs
you**. Then set the three stages to `sonnet-medium` in the workflow settings.

## Goals

- Use the monthly API credit of the Claude Max plan with Paseo.
- Pause work at a plan usage limit.
- Start the work again when the limit resets.

## The API credit

Source: [Monthly API credits for Max, Ultra, and Team plans](https://support.claude.com/en/articles/17154008).

| Topic          | Rule                                                                 |
| -------------- | -------------------------------------------------------------------- |
| Amount         | Max: $100 each month.                                                |
| Claim          | claude.ai, **Settings > Billing > API credits > Link organization**. |
| Link           | One Console organization. You cannot change it yourself.             |
| Covered        | Claude API, Message Batches, Agent SDK, `claude -p` with an API key. |
| Not covered    | Interactive Claude Code in a terminal, IDE, desktop or web.          |
| Plan login     | A plan login uses plan limits, not the credit.                       |
| Rollover       | None. The credit expires at the end of each billing cycle.           |
| Credit at zero | Requests stop, if the organization has no card or auto-reload.       |

**Caution:** Do not add auto-reload to the linked organization. Auto-reload charges your card.

**Unverified:** Paseo runs Claude through the Agent SDK. The article does not say how it
classifies a third-party host. Run one task, then read the balance in the Console.

## Cost of the current work

The source is `tasks.json` on the personal instance: 15 tasks from 19 to 23 December. The values
are the estimates that Claude Code reports at API prices.

| Stage     | Agents | Total  | Mean  |
| --------- | ------ | ------ | ----- |
| Intake    | 9      | $0.70  | $0.08 |
| Plan      | 8      | $13.53 | $1.69 |
| Build     | 10     | $29.18 | $2.92 |
| Review    | 10     | $7.11  | $0.71 |
| Research  | 1      | $2.37  | $2.37 |
| Conflicts | 2      | $0.22  | $0.11 |

The total is $53. The build stage now uses `flint-local` by default, which has no cost.

## Part 1: Spend the credit

### Credit options

| Option                        | Good                                     | Bad                                         |
| ----------------------------- | ---------------------------------------- | ------------------------------------------- |
| A. Sonnet stages use credit   | Predictable. Saves plan limits each day. | $100 possibly stays partly unused.          |
| B. All paid stages use credit | Uses the credit fast.                    | Opus plan and build use the credit in days. |
| C. Credit only at a limit     | Work continues at a plan limit.          | Credit expires in months with no limit.     |

Recommendation: A. The stages are `intake`, `review` and `conflicts`. In the sample, they cost
$8 for 15 tasks. Thus $100 is enough for about 185 tasks of that size each month.

After one month, read the balance. If much credit is unused, move `research` and `plan` to it.

### Steps

1. Link a Console organization on claude.ai.
2. Create an API key in that organization. Do not add a card.
3. Add `DM_ANTHROPIC_API_KEY` to `secrets/paseo.sops.json` in `infrastructure`.
4. Add the key to the `den-host` secret, `den-user-env.service` and `paseo.container` in `den`.
5. In `paseo-setup`, write the key to `/tmp/paseo-secrets`, as for the Notion token.
6. Add a `claude-credit` wrapper that exports `ANTHROPIC_API_KEY` from that file and runs `claude`.
7. Add a `credit` provider that uses the wrapper.
8. Add a `credit-sonnet-medium` profile and make it the default for the three stages.
9. Run `claude auth status` through the wrapper. Make sure that it reports the API key.
10. Run one task. Make sure that the Console balance decreases.

Do not add the key to the work instance.

An agent on the instance can read the key file. The limit of the loss is the credit balance,
if the organization has no card.

## Part 2: Pause at a limit and start again

### Current behavior

- A failed turn puts the task in **Needs you** with an error.
- The paid lane slot becomes free. The next queued task then starts and can hit the same limit.
- **Unverified:** A limit notice can also end the turn as completed text. The task then has no
  `workflow` block.

### Pause options

| Option                          | Good                                               | Bad                                                          |
| ------------------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| A. Community plugin             | No code. Covers agents outside the workflow.       | Does not know the lanes. The queue continues to start tasks. |
| B. Pause in the workflow plugin | Holds the paid lane. Keeps the task state correct. | You must build and test it. Covers workflow agents only.     |

Recommendation: B. Add A later, only if chats outside the workflow need it.

### Design for B

1. Find the limit notice in a failed turn or in the last text of a turn.
2. Read the reset time from the notice.
3. Set a `pausedUntil` time on the paid lane and save it. Do not start paid turns before it.
4. Do not put the task in **Needs you**. Show "Paused until <time>" on the card.
5. At the reset time, send the resume prompt to the same agent.
6. If the limit is still active, set a new time. If there is no time, try again in 30 minutes.
7. Do not pause the local lane or the `credit` provider.

A weekly limit and a 5-hour limit use the same steps. Only the reset time is different.

Before step 1, capture one real limit notice and add it to a test.

### Plugin for option A

[`babo-jeonguk/paseo-usage-auto-resume`](https://github.com/babo-jeonguk/paseo-usage-auto-resume),
release v1.4.6, MIT license.

- It needs Paseo 0.16.0 or later.
- It supports a `claude setup-token` login. It uses the limit notice, because that token cannot
  read usage.
- It keeps its schedule after a daemon restart.
- **Unverified:** Its documents do not say how it handles the weekly window.

**Caution:** A plugin runs without a sandbox. This plugin reads Claude sign-in data. The instance
holds a GitHub token and the commit signing key. Read the code and pin the version before you
install it.

```sh
paseo plugin install github:babo-jeonguk/paseo-usage-auto-resume
paseo plugin update usage-auto-resume --ref v1.4.6
```

## Order of work

1. Part 2, option B. It protects current work.
2. Part 1, option A.
