Poker

## Tournament submissions and approvals

Completed tournaments can be submitted from the tournament tool for
administrator review. The API and approval dashboard live in
`worker/`. See [the Worker setup guide](worker/README.md) for Cloudflare,
Turnstile, GitHub credential, Access, and deployment instructions.

The approval dashboard is served by the deployed Worker at `/admin`.
A tournament enters the public league only after an administrator approves
its GitHub pull request.
