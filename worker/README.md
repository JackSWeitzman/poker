# Poker Tournament API

Cloudflare Worker API for submitting completed poker tournaments to the
JackSWeitzman/poker GitHub repository for approval.

## Endpoints

- GET /health
- POST /submit
- GET /pending
- POST /approve/:number
- POST /reject/:number

All endpoints except /health require:

Authorization: Bearer YOUR_ADMIN_API_KEY

## Configuration

Set these Worker secrets:

- GITHUB_TOKEN
- ADMIN_API_KEY

Use a fine-grained GitHub personal access token restricted to this repository.

Required repository permissions:

- Contents: Read and write
- Pull requests: Read and write

Repository owner, repository name, base branch and allowed website origin
are configured in wrangler.toml.

## Local development

Install dependencies:

npm install

Set local secrets:

npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put ADMIN_API_KEY

Run locally:

npm run dev

Run tests:

npm test

## Deployment

Deploy:

npm run deploy

Set both secrets in the Cloudflare Worker dashboard or with Wrangler.

Never put GITHUB_TOKEN or ADMIN_API_KEY in public website JavaScript.

## Submission behaviour

The API validates a tournament export, calculates a canonical SHA-256
fingerprint, checks for exact duplicates in the official league and checks
for an existing open tournament submission pull request.

It creates a temporary branch from main, appends the original tournament
object to league.json, and opens a pull request against main.

Existing league fields and games are retained. The tournament export is
appended without recalculating scores or changing event history.

Only one pending tournament pull request is allowed at a time to reduce
conflicts caused by multiple submissions editing league.json concurrently.

Approving a submission merges the pull request. Rejecting a submission
closes it and attempts to delete its temporary branch.

## Important deployment note

The initial implementation uses a one-open-pull-request policy but does
not yet provide an atomic distributed lock for simultaneous submit requests.
Before public production use, add a Cloudflare Durable Object or equivalent
serialization mechanism and test the complete GitHub API workflow.
