# Claude API credit

Status: built. The `credit` provider and the `credit-sonnet-medium` profile are in the image. The
key is not set.

To turn the credit on, put the key in `DM_ANTHROPIC_API_KEY` in `secrets/paseo.sops.json`. Then
select the profile in **Settings > Threads** for the work that must use the credit.

Known gap: an empty credit balance does not fall back to the plan. Then select `sonnet-medium`
again.

The threads plugin pauses at a usage limit and continues after the reset. See the README.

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
classifies a third-party host. Run one thread, then read the balance in the Console.

## Steps

1. Link a Console organization on claude.ai.
2. Create an API key in that organization. Do not add a card.
3. Add `DM_ANTHROPIC_API_KEY` to `secrets/paseo.sops.json` in `infrastructure`.
4. Add the key to the `den-host` secret, `den-user-env.service` and `paseo.container` in `den`.
5. In `paseo-setup`, write the key to `/tmp/paseo-secrets`, as for the Notion token.
6. Add a `claude-credit` wrapper that exports `ANTHROPIC_API_KEY` from that file and runs `claude`.
7. Add a `credit` provider that uses the wrapper.
8. Add a `credit-sonnet-medium` profile.
9. Run `claude auth status` through the wrapper. Make sure that it reports the API key.
10. Run one thread on the profile. Make sure that the Console balance decreases.

Do not add the key to the work instance.

An agent on the instance can read the key file. The limit of the loss is the credit balance,
if the organization has no card.
