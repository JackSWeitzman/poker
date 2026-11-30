Poker

## Tournament submissions and approvals

Completed tournaments can be submitted from the tournament tool for
administrator review. The API and approval dashboard live in
`worker/`. See [the Worker setup guide](worker/README.md) for Cloudflare,
Turnstile, GitHub credential, Access, and deployment instructions.

The approval dashboard is served by the deployed Worker at `/admin`.
A tournament enters the public league only after an administrator approves
its GitHub pull request.

## Tournament payouts and deals

The tournament tool supports configurable finishing payouts, including any
number of paid places. Once rebuys are closed, the host can record a deal
using a straight chip-count split, an ICM calculation, fixed amounts, or a
custom negotiated split. Chip counts and the agreed guaranteed amounts are
saved with the tournament export. Any prize money left outside the deal is
distributed according to the remaining finishing payout schedule.
