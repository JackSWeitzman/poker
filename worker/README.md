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

The GitHub token and admin API key must never be placed in public website
JavaScript.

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
submission closes it and attempts to delete its temporary branch. Both
actions release the Durable Object queue lock.

## Automated tests

The test suite covers tournament validation, impossible dates, duplicate
finishing positions, stable JSON fingerprints, event-history preservation,
and the Durable Object queue lifecycle.

The GitHub API integration still requires a deployed staging test with
Cloudflare and a repository token before production use.
