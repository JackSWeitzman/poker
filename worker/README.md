# Poker Tournament API

Cloudflare Worker API for submitting completed poker tournaments to the
JackSWeitzman/poker GitHub repository for approval.

## Endpoints

- GET /health (public)
- POST /submit (public, protected by Cloudflare Turnstile)
- GET /pending (admin only)
- POST /approve/:number (admin only)
- POST /reject/:number (admin only)

## Security model

### Public tournament submissions

The completed tournament page submits its JSON export to POST /submit and
sends the Turnstile response token in the X-Turnstile-Token header.

The API verifies that token with Cloudflare before accepting the export.
The Turnstile site key is public and belongs in the website; the
TURNSTILE_SECRET_KEY must remain a Worker secret.

Configure these Worker values:

- TURNSTILE_SECRET_KEY (secret)
- TURNSTILE_HOSTNAME (optional hostname restriction)

### Admin approval

Admin endpoints accept a Cloudflare Access JWT in the
Cf-Access-Jwt-Assertion header. Protect the admin page and API hostname/path
with a Cloudflare Access application.

Configure these Worker variables:

- CF_ACCESS_TEAM_DOMAIN (for example, https://your-team.cloudflareaccess.com)
- CF_ACCESS_AUD (the Access application's audience tag)
- ADMIN_EMAILS (comma-separated allowlist of administrator email addresses)

The Worker validates the JWT signature against Cloudflare Access public
keys and checks issuer, audience, expiry, not-before, and the optional
email allowlist.

An ADMIN_API_KEY bearer token is also supported as a server-to-server
fallback and for local testing. Never put this key in browser JavaScript.

### GitHub credentials

Set this Worker secret:

- GITHUB_TOKEN

Use a fine-grained GitHub personal access token restricted to this
repository. Required repository permissions:

- Contents: Read and write
- Pull requests: Read and write

Never expose GITHUB_TOKEN to the browser.

## Local development

Install dependencies:

npm install

Set local secrets:

npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put ADMIN_API_KEY

Set the Cloudflare Access variables in wrangler.toml or the Worker
environment when testing Access authentication.

Run locally:

npm run dev

Run tests:

npm test

The local public submission endpoint still requires a valid Turnstile
token. For automated tests, the Turnstile verification boundary should be
tested with a mocked siteverify response or a dedicated staging secret.

## Deployment

Deploy:

npm run deploy

Configure the Worker secrets and variables described above in Cloudflare.
Create a Cloudflare Access application for the admin interface and API.
Create a Turnstile widget for the public tournament website and configure
its secret key in the Worker.

## Submission behaviour

The API validates a tournament export, calculates a canonical SHA-256
fingerprint, checks for exact duplicates in the official league and checks
for existing open tournament submission pull requests.

A Cloudflare Durable Object serialises submissions globally. Only one
submission can be created or awaiting approval at a time. The lock remains
held until the corresponding PR is approved or rejected. Interrupted
pre-PR claims expire after two minutes; attached PR claims do not expire.

The API creates a temporary branch from a fixed base commit, appends the
original tournament object to league.json, and opens a pull request against
the configured base branch.

Existing league fields and games are retained. The tournament export is
appended without recalculating scores or changing event history.

Before displaying or acting on a pending PR, the API verifies that the PR
targets the configured base branch, comes from the expected repository,
uses the expected branch prefix, changes only league.json, and that the
last game in that file matches the PR's SHA-256 marker.

Approving a submission merges the verified pull request. Rejecting a
submission closes the PR and attempts to delete its temporary branch. Both
actions release the Durable Object queue lock.

## Automated tests

The test suite covers tournament validation, impossible dates, duplicate
finishing positions, stable JSON fingerprints, event-history preservation,
and the Durable Object queue lifecycle.

The GitHub API integration still requires a deployed staging test with
Cloudflare and a repository token before production use.
