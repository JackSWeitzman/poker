# Poker Tournament API

Cloudflare Worker API and administrator interface for the
JackSWeitzman/poker GitHub Pages league.

## Routes

- `GET /health`: public health check.
- `POST /submit`: public tournament submission, protected by Turnstile.
- `GET /pending`: administrator-only pending submissions.
- `POST /approve/:number`: administrator-only approval and merge.
- `POST /reject/:number`: administrator-only rejection.
- `GET /admin` or `GET /admin.html`: administrator approval dashboard.

The dashboard is served by the Worker at the same origin as its API. This
avoids putting an administrator token in browser JavaScript and avoids
cross-origin Access-cookie problems. Protect the dashboard and admin API
routes with Cloudflare Access.

## Security model

### Public submissions

The completed tournament page posts its original JSON export to
`POST /submit` and sends the Turnstile response token in
`X-Turnstile-Token`.

Configure these public website values in `poker-night.html` after setup:

- `SUBMISSION_API_URL`: deployed Worker URL, including `https://`, no
  trailing slash.
- `TURNSTILE_SITE_KEY`: public Turnstile site key.

The site key is intentionally public. The secret key must never be placed
in the website repository.

Worker configuration:

- `TURNSTILE_SECRET_KEY` (secret).
- `TURNSTILE_HOSTNAME` (optional hostname restriction; use
  `jacksweitzman.github.io` for the current GitHub Pages host).

The Worker allows the configured `ALLOWED_ORIGIN` for public submissions
and its own origin for the same-origin administrator interface.

### Administrator dashboard and Cloudflare Access

The dashboard is served from the Worker at `/admin`. Open that URL only
after deployment and Access setup.

Create a Cloudflare Access self-hosted application for the deployed
Worker hostname (a `workers.dev` hostname is supported). Configure the
application to protect these paths:

- `/admin`
- `/admin.html`
- `/pending`
- `/approve/*`
- `/reject/*`

Use an allow policy restricted to your administrator identity. Do not make
these routes publicly accessible. Prefer path-based protection so the
public `/health` and `/submit` routes remain reachable. If you instead
enable Worker-level Access for the entire Worker, add explicit public
bypass policies for `/health` and `/submit` or tournament submissions
will be blocked before they reach the Worker.

Cloudflare supports Access on a Worker, a `workers.dev` hostname, a
custom domain, or a specific path. The Worker independently validates the
Cloudflare Access JWT before serving the dashboard and on every
administrative API request, so Access at the edge is not the only check.

Configure Worker variables:

- `CF_ACCESS_TEAM_DOMAIN`: for example
  `https://your-team.cloudflareaccess.com`.
- `CF_ACCESS_AUD`: audience tag from the Access application.
- `ADMIN_EMAILS`: optional comma-separated administrator email allowlist.

The browser dashboard does not use or contain an API key. An
`ADMIN_API_KEY` bearer fallback remains available only for server-to-server
administration and local testing. Never place it in HTML or JavaScript.

### GitHub credentials

Set the Worker secret `GITHUB_TOKEN` to a fine-grained token restricted to
this repository. Required permissions:

- Contents: Read and write.
- Pull requests: Read and write.

Never expose this token to the browser.

## Cloudflare setup and deployment

1. Create a Cloudflare Worker named `poker-tournament-api`.
2. From the `worker` directory, install dependencies with `npm install`.
3. Configure the GitHub token:
   `npx wrangler secret put GITHUB_TOKEN`.
4. Configure the Turnstile secret:
   `npx wrangler secret put TURNSTILE_SECRET_KEY`.
5. Set the Worker variables in the Cloudflare dashboard or Wrangler:
   `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, and optionally
   `ADMIN_EMAILS`, `TURNSTILE_HOSTNAME`.
6. Create a Turnstile widget allowing the public website hostname
   `jacksweitzman.github.io`. Copy its site key for the tournament page.
7. Deploy with `npm run deploy`.
8. Configure Cloudflare Access for the Worker hostname and the paths listed
   above. Verify that an unauthenticated browser cannot open `/admin` or
   call any admin endpoint.
9. Set `SUBMISSION_API_URL` and `TURNSTILE_SITE_KEY` in
   `poker-night.html`, commit that configuration, and publish the website.
10. Test a real submission, approve it from `/admin`, and confirm the
    official `league.json` and public standings update. Also test rejection
    and duplicate submissions.

The dashboard is hosted by the Worker itself using the `worker/public`
asset directory. It shares the API origin, so the browser uses the existing
Cloudflare Access session. No Access token or GitHub credential is stored
in page code.

## Local development

From `worker/`:

```sh
npm install
npm run dev
npm test
```

The public submission endpoint requires a valid Turnstile token. For local
end-to-end testing, use a dedicated Turnstile test configuration or mock
the siteverify boundary. Do not disable the production challenge.

## Submission behaviour and data compatibility

The API validates the tournament export, calculates a canonical SHA-256
fingerprint, checks for exact duplicates in the official league, and checks
for existing open tournament submission pull requests.

A Cloudflare Durable Object serialises submissions globally. Only one
submission can be created or awaiting approval at a time. The lock remains
held until its PR is approved or rejected. Interrupted pre-PR claims expire
after two minutes; attached PR claims do not expire.

The API creates a temporary branch from a fixed base commit, appends the
original tournament object to `league.json`, and opens a pull request
against the configured base branch. Existing league fields and games are
retained. The API does not recalculate scores, rewrite player statistics,
or alter tournament event history.

Before displaying or acting on a pending PR, the API verifies that the PR
targets the configured base branch, comes from the expected repository,
uses the expected branch prefix, changes only `league.json`, and that the
last game in that file matches the PR's SHA-256 marker.

Approving merges the verified PR. Rejecting closes it and attempts to
delete its temporary branch. Both actions release the queue lock.

## Automated tests and remaining live checks

Run `npm test` before deployment. Tests cover tournament validation,
calendar dates, duplicate finishing positions, canonical JSON fingerprints,
event-history preservation, queue locking, and origin handling.

Unit tests do not prove that Cloudflare, Turnstile, Access, GitHub credentials,
or live PR merging are configured correctly. A staging end-to-end test is
required before production use.
