const GITHUB_API = "https://api.github.com";
const MAX_BODY_BYTES = 1_000_000;
const PR_MARKER = "<!-- poker-tournament-submission:";
const QUEUE_NAME = "league-submission-queue";
const CREATING_STALE_MS = 2 * 60 * 1000;
let accessKeysCache = null;
let accessKeysExpiry = 0;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const requestOrigin = new URL(request.url).origin;
    // The public tournament page is cross-origin; the admin UI is served by
    // this Worker and therefore uses its own origin. Do not allow arbitrary
    // origins, and never rely on CORS as an authentication mechanism.
    const allowedOrigin = [env.ALLOWED_ORIGIN, requestOrigin].filter(Boolean);

    if (origin && !allowedOrigin.includes(origin)) {
      return json({ error: "Origin not allowed." }, 403, origin, allowedOrigin);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin, allowedOrigin)
      });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if ((path === "/admin" || path === "/admin.html") && request.method === "GET") {
        const authError = await authenticateAdmin(request, env);
        if (authError) return json({ error: authError }, 401, origin, allowedOrigin);
        if (!env.ASSETS) return json({ error: "Admin interface assets are not configured." }, 503, origin, allowedOrigin);
        const assetUrl = new URL("/admin.html", request.url);
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }

      if (path === "/health" && request.method === "GET") {
        return json({ ok: true, service: "poker-tournament-api" }, 200, origin, allowedOrigin);
      }

      if (path === "/submit" && request.method === "POST") {
        const challengeError = await verifyTurnstile(request, env);
        if (challengeError) return json({ error: challengeError }, 403, origin, allowedOrigin);
        return await submitTournament(request, env, origin, allowedOrigin);
      }

      const isApproveRoute = path.startsWith("/approve/") && /^[0-9]+$/.test(path.slice(9));
      const isRejectRoute = path.startsWith("/reject/") && /^[0-9]+$/.test(path.slice(8));
      if (
        (path === "/pending" && request.method === "GET") ||
        (isApproveRoute && request.method === "POST") ||
        (isRejectRoute && request.method === "POST")
      ) {
        const authError = await authenticateAdmin(request, env);
        if (authError) return json({ error: authError }, 401, origin, allowedOrigin);
      }

      if ((path === "/admin/tournaments" && request.method === "GET") ||
          (/^\/admin\/tournaments\/[0-9]+$/.test(path) && request.method === "POST")) {
        const authError = await authenticateAdmin(request, env);
        if (authError) return json({ error: authError }, 401, origin, allowedOrigin);
      }

      if (path === "/admin/tournaments" && request.method === "GET") {
        return await listAdminTournaments(env, origin, allowedOrigin);
      }
      if (/^\/admin\/tournaments\/[0-9]+$/.test(path) && request.method === "POST") {
        return await proposeTournamentCorrection(request, Number(path.split("/").pop()), env, origin, allowedOrigin);
      }

      if ((path === "/admin/league" && request.method === "GET") ||
          (path === "/admin/aliases" && request.method === "POST") ||
          (path === "/admin/player-photos" && (request.method === "GET" || request.method === "POST"))) {
        const authError = await authenticateAdmin(request, env);
        if (authError) return json({ error: authError }, 401, origin, allowedOrigin);
      }

      if (path === "/admin/league" && request.method === "GET") {
        const { league } = await getLeague(env);
        const players = [...new Set(league.games.flatMap(game =>
          (game.players || []).map(player => String(player.name || "").trim()).filter(Boolean)
        ))].sort((a, b) => a.localeCompare(b));
        return json({ players, aliases: league.aliases || {} }, 200, origin, allowedOrigin);
      }
      if (path === "/admin/aliases" && request.method === "POST") {
        return await proposeAliasUpdate(request, env, origin, allowedOrigin);
      }
      if (path === "/admin/player-photos" && request.method === "GET") {
        const { photos } = await getPlayerPhotos(env);
        const { league } = await getLeague(env);
        const players = canonicalPlayerNames(league).sort((a, b) => a.localeCompare(b));
        return json({ players, photos }, 200, origin, allowedOrigin);
      }
      if (path === "/admin/player-photos" && request.method === "POST") {
        return await proposePlayerPhotos(request, env, origin, allowedOrigin);
      }

      if (path === "/pending" && request.method === "GET") {
        return await listPending(env, origin, allowedOrigin);
      }
      if (isApproveRoute && request.method === "POST") {
        return await approveSubmission(Number(path.slice(9)), env, origin, allowedOrigin);
      }
      if (isRejectRoute && request.method === "POST") {
        return await rejectSubmission(Number(path.slice(8)), env, origin, allowedOrigin);
      }

      return json({ error: "Not found." }, 404, origin, allowedOrigin);
    } catch (error) {
      console.error("API error:", error);
      return json(
        { error: error.publicMessage || "The server encountered an error." },
        error.status || 500,
        origin,
        allowedOrigin
      );
    }
  }
};

/**
 * Durable Object: serialises submissions across all Worker instances.
 * A claim is held until its PR is approved/rejected, not merely until the
 * HTTP request finishes. A short timeout only applies to an interrupted
 * claim that has not yet been attached to a PR.
 */
export class SubmissionQueue {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    let body;
    try { body = await request.json(); }
    catch { return Response.json({ error: "Invalid queue request." }, { status: 400 }); }

    const action = new URL(request.url).pathname.replace(/^\//, "");

    return this.state.blockConcurrencyWhile(async () => {
      const storage = this.state.storage;
      const current = await storage.get("pending");

      if (action === "get") {
        return Response.json({ pending: current || null });
      }

      if (action === "claim") {
        const now = Date.now();
        if (current) {
          const staleCreatingClaim =
            current.status === "creating" &&
            now - current.updatedAt > CREATING_STALE_MS;

          if (staleCreatingClaim) {
            await storage.delete("pending");
          } else {
            return Response.json({ claimed: false, pending: current });
          }
        }

        const pending = {
          claimId: body.claimId,
          hash: body.hash,
          status: "creating",
          updatedAt: now,
          pullRequest: null
        };
        await storage.put("pending", pending);
        return Response.json({ claimed: true, pending });
      }

      if (action === "attach") {
        if (!current || current.claimId !== body.claimId) {
          return Response.json({ attached: false }, { status: 409 });
        }
        const pending = {
          ...current,
          status: "submitted",
          pullRequest: body.pullRequest,
          updatedAt: Date.now()
        };
        await storage.put("pending", pending);
        return Response.json({ attached: true, pending });
      }

      if (action === "release") {
        if (current && current.claimId === body.claimId) {
          await storage.delete("pending");
        }
        return Response.json({ released: true });
      }

      if (action === "complete") {
        if (current && current.pullRequest === body.pullRequest) {
          await storage.delete("pending");
        }
        return Response.json({ completed: true });
      }

      return Response.json({ error: "Unknown queue action." }, { status: 404 });
    });
  }
}

function corsHeaders(origin, allowedOrigin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Turnstile-Token",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  const allowed = Array.isArray(allowedOrigin) ? allowedOrigin : [allowedOrigin];
  if (origin && allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function json(data, status = 200, origin = null, allowedOrigin = null) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin, allowedOrigin)
    }
  });
}

function fail(message, status = 400) {
  const error = new Error(message);
  error.publicMessage = message;
  error.status = status;
  throw error;
}

async function authenticateAdmin(request, env) {
  const accessAssertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (accessAssertion) {
    return await verifyAccessJwt(accessAssertion, env)
      ? null
      : "Cloudflare Access authentication failed.";
  }

  // API-key fallback is intended for server-to-server administration and
  // local testing only. Never embed ADMIN_API_KEY in browser JavaScript.
  const expected = env.ADMIN_API_KEY;
  const header = request.headers.get("Authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (expected && supplied && constantTimeEqual(supplied, expected)) return null;
  return "Admin authentication required.";
}

async function verifyAccessJwt(token, env) {
  const rawTeamDomain = env.CF_ACCESS_TEAM_DOMAIN || "";
  const teamDomain = rawTeamDomain.endsWith("/") ? rawTeamDomain.slice(0, -1) : rawTeamDomain;
  const audience = env.CF_ACCESS_AUD;
  if (!teamDomain || !audience) return false;

  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const decodePart = part => {
      const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
      return JSON.parse(atob(padded));
    };
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    if (header.alg !== "RS256" || !header.kid) return false;

    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(claims.exp) || claims.exp <= now) return false;
    if (claims.nbf !== undefined && claims.nbf > now) return false;
    if (claims.iss !== teamDomain) return false;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(audience)) return false;

    const allowedEmails = (env.ADMIN_EMAILS || "")
      .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
    if (allowedEmails.length && !allowedEmails.includes(String(claims.email || "").toLowerCase())) {
      return false;
    }

    if (!accessKeysCache || accessKeysExpiry <= Date.now()) {
      const response = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
      if (!response.ok) return false;
      const data = await response.json();
      accessKeysCache = data.keys || [];
      accessKeysExpiry = Date.now() + 5 * 60 * 1000;
    }

    const jwk = accessKeysCache.find(key => key.kid === header.kid);
    if (!jwk) {
      accessKeysCache = null;
      accessKeysExpiry = 0;
      return false;
    }

    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const signatureBase64 = parts[2].replace(/-/g, "+").replace(/_/g, "/");
    const paddedSignature = signatureBase64 + "=".repeat((4 - signatureBase64.length % 4) % 4);
    const signature = Uint8Array.from(atob(paddedSignature), char => char.charCodeAt(0));
    const signedContent = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signedContent);
  } catch (error) {
    console.error("Cloudflare Access JWT validation failed:", error);
    return false;
  }
}

async function verifyTurnstile(request, env) {
  if (!env.TURNSTILE_SECRET_KEY) return "Tournament submission protection is not configured.";
  const token = request.headers.get("X-Turnstile-Token");
  if (!token || token.length > 2048) return "Complete the security check before submitting.";

  const form = new URLSearchParams({
    secret: env.TURNSTILE_SECRET_KEY,
    response: token
  });
  const remoteIp = request.headers.get("CF-Connecting-IP");
  if (remoteIp) form.set("remoteip", remoteIp);

  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form
    });
    if (!response.ok) return "The security check could not be verified.";
    const result = await response.json();
    if (!result.success) return "The security check failed. Please try again.";
    if (env.TURNSTILE_HOSTNAME && result.hostname !== env.TURNSTILE_HOSTNAME) {
      return "The security check came from an unexpected website.";
    }
    return null;
  } catch (error) {
    console.error("Turnstile verification error:", error);
    return "The security check is temporarily unavailable.";
  }
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) fail("Request body is too large.", 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    fail("Request body is too large.", 413);
  }
  try { return JSON.parse(text); }
  catch { fail("Request body must contain valid JSON."); }
}

function isValidDateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

export function validateTournament(game) {
  if (!game || typeof game !== "object" || Array.isArray(game)) {
    return "Tournament data must be a JSON object.";
  }

  if (!isValidDateOnly(game.date)) return "Tournament date must be a real date in YYYY-MM-DD format.";
  if (typeof game.preset !== "string" || !game.preset.trim()) {
    return "Tournament preset is missing.";
  }
  if (!Array.isArray(game.players) || game.players.length < 2) {
    return "A completed tournament must contain at least two players.";
  }

  const places = new Set();
  for (const player of game.players) {
    if (!player || typeof player !== "object" || typeof player.name !== "string" || !player.name.trim()) {
      return "Every player must have a name.";
    }
    if (!Number.isInteger(player.place) || player.place < 1) {
      return `Invalid finishing position for ${player.name}.`;
    }
    if (places.has(player.place)) return `Duplicate finishing position: ${player.place}.`;
    places.add(player.place);
  }

  if (!Array.isArray(game.awards)) return "Tournament awards must be an array.";
  if (!Array.isArray(game.events)) return "Tournament event history must be an array.";
  if (!Array.isArray(game.structure)) return "Tournament blind structure must be an array.";
  if (!game.settings || typeof game.settings !== "object" || Array.isArray(game.settings)) {
    return "Tournament settings are missing.";
  }

  for (const field of ["startedAt", "endedAt"]) {
    if (
      game[field] !== null &&
      game[field] !== undefined &&
      (typeof game[field] !== "string" || Number.isNaN(Date.parse(game[field])))
    ) return `Tournament ${field} time is invalid.`;
  }

  if (game.payoutSchedule !== undefined) {
    if (!Array.isArray(game.payoutSchedule) || game.payoutSchedule.length === 0) {
      return "Tournament payout schedule must be a non-empty array.";
    }
    const validMoney = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (!game.payoutSchedule.every(validMoney)) {
      return "Tournament payout schedule contains an invalid amount.";
    }
    const toCents = value => Math.round(value * 100);
    const scheduledTotal = game.payoutSchedule.reduce((sum, value) => sum + toCents(value), 0);
    if (!validMoney(game.prizePool) || scheduledTotal !== toCents(game.prizePool)) {
      return "Tournament payout schedule must add up exactly to the prize pool.";
    }
  }

  if (game.deal !== undefined && game.deal !== null) {
    const deal = game.deal;
    const validMoney = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
    const toCents = value => Math.round(value * 100);
    const sumCents = values => values.reduce((sum, value) => sum + toCents(value), 0);
    const methods = new Set(["chip", "icm", "fixed", "custom"]);

    if (!deal || typeof deal !== "object" || Array.isArray(deal) || !methods.has(deal.method)) {
      return "Tournament deal method is invalid.";
    }
    if (!Array.isArray(game.payoutSchedule) || !Array.isArray(deal.players) || deal.players.length < 2) {
      return "Tournament deal is missing its payout schedule or remaining players.";
    }
    if (!validMoney(deal.dealPool) || deal.dealPool <= 0 || !validMoney(deal.contestedPool)) {
      return "Tournament deal pool amounts are invalid.";
    }
    if (!Array.isArray(deal.sourcePayouts) || !Array.isArray(deal.remainingPayouts) ||
        !Array.isArray(deal.contestedPayouts) ||
        deal.sourcePayouts.length !== game.payoutSchedule.length ||
        deal.remainingPayouts.length !== deal.contestedPayouts.length ||
        deal.remainingPayouts.length > deal.players.length) {
      return "Tournament deal payout breakdown is invalid.";
    }
    if (![deal.sourcePayouts, deal.remainingPayouts, deal.contestedPayouts].every(values => values.every(validMoney))) {
      return "Tournament deal payout breakdown contains an invalid amount.";
    }
    if (sumCents(deal.sourcePayouts) !== toCents(game.prizePool) ||
        deal.sourcePayouts.some((value, index) => toCents(value) !== toCents(game.payoutSchedule[index]))) {
      return "Tournament deal source payouts do not match the tournament payout schedule.";
    }
    if (sumCents(deal.players.map(player => player?.amount)) !== toCents(deal.dealPool)) {
      return "Agreed deal amounts must add up exactly to the guaranteed deal pool.";
    }
    if (sumCents(deal.remainingPayouts) !== toCents(deal.dealPool + deal.contestedPool) ||
        sumCents(deal.contestedPayouts) !== toCents(deal.contestedPool) ||
        deal.remainingPayouts.some((value, index) => toCents(value) !== toCents(deal.sourcePayouts[index] || 0))) {
      return "Tournament deal contested payouts do not reconcile with the remaining prize pool.";
    }

    const names = new Set();
    const ids = new Set();
    for (const player of deal.players) {
      if (!player || typeof player !== "object" || typeof player.name !== "string" ||
          !player.name.trim() || !validMoney(player.amount)) {
        return "Tournament deal contains an invalid player agreement.";
      }
      if (names.has(player.name) || (player.id !== undefined && ids.has(player.id))) {
        return "Tournament deal contains a duplicate player.";
      }
      names.add(player.name);
      if (player.id !== undefined) ids.add(player.id);
      if ((deal.method === "chip" || deal.method === "icm") &&
          (typeof player.chips !== "number" || !Number.isFinite(player.chips) || player.chips <= 0)) {
        return "Chip-count and ICM deals require a positive chip count for every remaining player.";
      }
      if (player.chips !== undefined && player.chips !== null &&
          (typeof player.chips !== "number" || !Number.isFinite(player.chips) || player.chips <= 0)) {
        return "Optional chip counts in a custom deal must be positive numbers.";
      }
      const result = game.players.find(item => item.name === player.name);
      if (!result || !Number.isInteger(result.place) || result.place > deal.players.length) {
        return "Every deal participant must be a player who remained in the tournament when the deal was made.";
      }
    }
    if (typeof deal.agreedAt !== "string" || Number.isNaN(Date.parse(deal.agreedAt))) {
      return "Tournament deal agreement time is invalid.";
    }
  }

  return null;
}

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(stableStringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function repository(env) {
  if (!env.GITHUB_OWNER || !env.GITHUB_REPO || !env.GITHUB_BASE_BRANCH || !env.GITHUB_TOKEN) {
    fail("GitHub integration has not been configured.", 500);
  }
  if (!env.SUBMISSION_QUEUE) fail("Submission queue is not configured.", 500);
  return { owner: env.GITHUB_OWNER, repo: env.GITHUB_REPO, base: env.GITHUB_BASE_BRANCH };
}

async function queueRequest(env, action, payload = {}) {
  const id = env.SUBMISSION_QUEUE.idFromName(QUEUE_NAME);
  const stub = env.SUBMISSION_QUEUE.get(id);
  const response = await stub.fetch(`https://submission-queue.internal/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok) fail("The submission queue could not complete the request.", 503);
  return result;
}

async function github(env, path, options = {}) {
  const { owner, repo } = repository(env);
  const response = await fetch(`${GITHUB_API}/repos/${owner}/${repo}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "poker-tournament-api",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = { message: text }; }

  if (!response.ok) {
    console.error("GitHub API error:", response.status, data);
    const error = new Error(data.message || "GitHub API request failed.");
    error.status = response.status === 409 ? 409 : 502;
    error.publicMessage = response.status === 409
      ? "GitHub reported a conflict. The repository may have changed. Please retry."
      : response.status === 404
        ? "The requested GitHub resource could not be found."
        : "GitHub could not complete the requested operation.";
    throw error;
  }
  return data;
}

function encodeGitRef(ref) {
  return ref.split("/").map(encodeURIComponent).join("/");
}

function decodeBase64Utf8(value) {
  const binary = atob(value.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function getLeague(env, ref) {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const file = await github(env, `/contents/league.json${query}`);
  if (!file.content || file.encoding !== "base64") fail("Could not read league.json from GitHub.", 502);

  let league;
  try { league = JSON.parse(decodeBase64Utf8(file.content)); }
  catch { fail("The existing league.json file is not valid JSON.", 500); }

  if (!league || typeof league !== "object" || Array.isArray(league) || !Array.isArray(league.games)) {
    fail("The existing league.json does not contain a games array.", 500);
  }
  return { league, sha: file.sha };
}

async function getOpenPullRequests(env) {
  const prs = await github(
    env,
    `/pulls?state=open&per_page=100&base=${encodeURIComponent(env.GITHUB_BASE_BRANCH)}`
  );
  return prs.filter(pr =>
    typeof pr.body === "string" &&
    pr.body.includes(PR_MARKER) &&
    pr.head?.ref?.startsWith("tournament/")
  );
}

function markerFor(hash) {
  return `${PR_MARKER}${hash} -->`;
}

function hashFromPullRequest(pr) {
  const match = (pr.body || "").match(/<!-- poker-tournament-submission:([a-f0-9]{64}) -->/);
  return match ? match[1] : null;
}

async function submitTournament(request, env, origin, allowedOrigin) {
  const game = await readJsonBody(request);
  const validationError = validateTournament(game);
  if (validationError) return json({ error: validationError }, 400, origin, allowedOrigin);

  const hash = await sha256(game);
  const { base } = repository(env);
  const baseRef = await github(env, `/git/ref/heads/${encodeGitRef(base)}`);
  const { league: initialLeague } = await getLeague(env, baseRef.object.sha);

  const initialHashes = await Promise.all(initialLeague.games.map(existing => sha256(existing)));
  if (initialHashes.includes(hash)) {
    return json({ error: "This exact tournament is already in the official league.", duplicate: true }, 409, origin, allowedOrigin);
  }

  const claimId = crypto.randomUUID();
  const claim = await queueRequest(env, "claim", { claimId, hash });
  if (!claim.claimed) {
    const pending = claim.pending;
    return json({
      error: pending?.hash === hash
        ? "This tournament is already being submitted or is awaiting approval."
        : "Another tournament is being submitted or is awaiting approval.",
      pendingPullRequest: pending?.pullRequest || null
    }, 409, origin, allowedOrigin);
  }

  try {
    // Re-check while holding the distributed lock, including any PR created
    // by an earlier request before the queue was introduced.
    const openPRs = await getOpenPullRequests(env);
    if (openPRs.length > 0) {
      const duplicate = openPRs.some(pr => hashFromPullRequest(pr) === hash);
      return json({
        error: duplicate
          ? "This tournament already has a pending approval request."
          : "Another tournament is awaiting approval. Approve or reject it before submitting another.",
        duplicate,
        pendingPullRequest: openPRs[0].number
      }, 409, origin, allowedOrigin);
    }

    const { league, sha: leagueSha } = await getLeague(env, baseRef.object.sha);
    const existingHashes = await Promise.all(league.games.map(existing => sha256(existing)));
    if (existingHashes.includes(hash)) {
      return json({ error: "This exact tournament is already in the official league.", duplicate: true }, 409, origin, allowedOrigin);
    }

    const branch = `tournament/${game.date}-${hash.slice(0, 12)}`;
    await github(env, "/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha })
    });

    league.games.push(game);
    const updatedContent = `${JSON.stringify(league, null, 2)}\n`;
    await github(env, "/contents/league.json", {
      method: "PUT",
      body: JSON.stringify({
        message: `Submit tournament for ${game.date}`,
        content: encodeBase64Utf8(updatedContent),
        sha: leagueSha,
        branch
      })
    });

    const winner = game.players.find(player => player.place === 1);
    const body = [
      "## Tournament submission",
      "",
      `**Date:** ${game.date}`,
      `**Preset:** ${game.preset}`,
      `**Players:** ${game.players.length}`,
      `**Winner:** ${winner ? winner.name : "Unknown"}`,
      "",
      "Created automatically by the Poker Tournament API.",
      "",
      "The original tournament export has been appended to league.json without recalculating its results.",
      "",
      "Please review the proposed game before approving.",
      "",
      markerFor(hash)
    ].join("\n");

    const pullRequest = await github(env, "/pulls", {
      method: "POST",
      body: JSON.stringify({
        title: `Tournament submission: ${game.date}`,
        head: branch,
        base,
        body,
        maintainer_can_modify: false
      })
    });

    await queueRequest(env, "attach", {
      claimId,
      pullRequest: pullRequest.number
    });

    return json({
      ok: true,
      message: "Tournament submitted for approval.",
      pullRequest: {
        number: pullRequest.number,
        url: pullRequest.html_url,
        title: pullRequest.title
      }
    }, 201, origin, allowedOrigin);
  } catch (error) {
    await queueRequest(env, "release", { claimId }).catch(queueError => {
      console.error("Could not release submission claim:", queueError);
    });
    throw error;
  } finally {
    // A deliberate early-return response (e.g. a legacy open PR) must not
    // leave a claim behind. A successfully attached PR is unaffected.
    const current = await queueRequest(env, "get").catch(() => null);
    if (current?.pending?.claimId === claimId && current.pending.status === "creating") {
      await queueRequest(env, "release", { claimId }).catch(() => {});
    }
  }
}

async function listAdminTournaments(env, origin, allowedOrigin) {
  const { league } = await getLeague(env);
  const tournaments = await Promise.all(league.games.map(async (game, index) => ({
    index,
    date: game.date,
    preset: game.preset,
    players: (game.players || []).length,
    entries: game.entries ?? null,
    prizePool: game.prizePool ?? null,
    winner: game.players?.find(player => player.place === 1)?.name || "Unknown",
    hash: await sha256(game),
    game
  })));
  tournaments.sort((a, b) => b.date.localeCompare(a.date) || b.index - a.index);
  return json({ tournaments }, 200, origin, allowedOrigin);
}

async function proposeTournamentCorrection(request, index, env, origin, allowedOrigin) {
  const body = await readJsonBody(request);
  if (!Number.isInteger(index) || index < 0 || !body || typeof body.originalHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.originalHash) || !body.tournament || typeof body.tournament !== "object" ||
      Array.isArray(body.tournament)) {
    return json({ error: "A valid tournament index, original hash and replacement tournament are required." }, 400, origin, allowedOrigin);
  }

  const validationError = validateTournament(body.tournament);
  if (validationError) return json({ error: validationError }, 400, origin, allowedOrigin);

  const { base } = repository(env);
  const baseRef = await github(env, `/git/ref/heads/${encodeGitRef(base)}`);
  const { league, sha: leagueSha } = await getLeague(env, baseRef.object.sha);
  if (index >= league.games.length) {
    return json({ error: "This tournament no longer exists at the selected position. Reload the archive and try again." }, 409, origin, allowedOrigin);
  }
  const currentHash = await sha256(league.games[index]);
  if (currentHash !== body.originalHash) {
    return json({ error: "This tournament has changed since it was loaded. Reload it before submitting a correction." }, 409, origin, allowedOrigin);
  }

  const replacement = body.tournament;
  const duplicate = await Promise.all(league.games.map(async (game, gameIndex) =>
    gameIndex !== index && await sha256(game) === await sha256(replacement)
  ));
  if (duplicate.some(Boolean)) {
    return json({ error: "An identical tournament already exists elsewhere in the league." }, 409, origin, allowedOrigin);
  }

  const oldGame = league.games[index];
  league.games[index] = replacement;
  const branch = `admin/tournament-correction-${replacement.date}-${Date.now()}`;
  await github(env, "/git/refs", {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha })
  });
  await github(env, "/contents/league.json", {
    method: "PUT",
    body: JSON.stringify({
      message: `Correct historical tournament ${oldGame.date}`,
      content: encodeBase64Utf8(`${JSON.stringify(league, null, 2)}\n`),
      sha: leagueSha,
      branch
    })
  });
  const pullRequest = await github(env, "/pulls", {
    method: "POST",
    body: JSON.stringify({
      title: `Correct tournament: ${oldGame.date}`,
      head: branch,
      base,
      body: [
        "## Historical tournament correction",
        "",
        `- Original date: ${oldGame.date}`,
        `- Updated date: ${replacement.date}`,
        `- Original preset: ${oldGame.preset}`,
        `- Updated preset: ${replacement.preset}`,
        "",
        "The replacement record passed the tournament validation rules.",
        "The full tournament record, including events, deal details, payout schedule and player financials, is preserved in the proposed league data.",
        "",
        "Please inspect the diff carefully before merging. This PR does not change the live league until merged."
      ].join("\n"),
      maintainer_can_modify: false
    })
  });
  return json({
    ok: true,
    message: "Tournament correction submitted for review.",
    pullRequest: { number: pullRequest.number, url: pullRequest.html_url, title: pullRequest.title }
  }, 201, origin, allowedOrigin);
}


function canonicalPlayerNames(league) {
  const aliases = new Map();
  for (const [canonical, values] of Object.entries(league.aliases || {})) {
    if (Array.isArray(values)) values.forEach(alias => aliases.set(String(alias).toLocaleLowerCase(), canonical));
  }
  const names = new Set(Object.keys(league.aliases || {}));
  for (const game of league.games || []) {
    for (const player of game.players || []) {
      const raw = String(player.name || "").trim();
      if (raw) names.add(aliases.get(raw.toLocaleLowerCase()) || raw);
    }
  }
  return [...names].filter(Boolean);
}

async function getPlayerPhotos(env, ref) {
  const { base } = repository(env);
  const target = ref || base;
  const file = await github(env, `/contents/player-photos.json?ref=${encodeURIComponent(target)}`);
  if (!file.content || file.encoding !== "base64") fail("Could not read player-photos.json from GitHub.", 502);
  let photos;
  try { photos = JSON.parse(decodeBase64Utf8(file.content)); }
  catch { fail("The player-photos.json file is not valid JSON.", 500); }
  if (!photos || typeof photos !== "object" || Array.isArray(photos)) fail("The player photo library has an invalid format.", 500);
  return { photos, sha: file.sha };
}

async function proposePlayerPhotos(request, env, origin, allowedOrigin) {
  const body = await readJsonBody(request);
  if (!body?.photos || typeof body.photos !== "object" || Array.isArray(body.photos)) {
    return json({ error: "Photos must be supplied as a player-to-image object." }, 400, origin, allowedOrigin);
  }
  const { base } = repository(env);
  const baseRef = await github(env, `/git/ref/heads/${encodeGitRef(base)}`);
  const { league } = await getLeague(env, baseRef.object.sha);
  const knownPlayers = new Set(canonicalPlayerNames(league));
  const cleanPhotos = {};
  let totalSize = 0;
  for (const [rawName, image] of Object.entries(body.photos)) {
    const name = rawName.trim();
    if (!knownPlayers.has(name)) return json({ error: `Unknown canonical player: ${rawName}` }, 400, origin, allowedOrigin);
    if (typeof image !== "string" || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) {
      return json({ error: `The photo for ${name} must be a JPEG image.` }, 400, origin, allowedOrigin);
    }
    if (image.length > 70000) return json({ error: `The photo for ${name} is too large. Please use a smaller image.` }, 413, origin, allowedOrigin);
    totalSize += image.length;
    cleanPhotos[name] = image;
  }
  if (totalSize > 800000) return json({ error: "The combined player photo library is too large. Please reduce the image sizes." }, 413, origin, allowedOrigin);

  const { photos: currentPhotos, sha: photosSha } = await getPlayerPhotos(env, baseRef.object.sha);
  if (JSON.stringify(cleanPhotos) === JSON.stringify(currentPhotos)) {
    return json({ error: "There are no player photo changes to submit." }, 400, origin, allowedOrigin);
  }
  const branch = `admin/player-photos-${Date.now()}`;
  await github(env, "/git/refs", {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha })
  });
  await github(env, "/contents/player-photos.json", {
    method: "PUT",
    body: JSON.stringify({
      message: "Update synchronized player profile photos",
      content: encodeBase64Utf8(`${JSON.stringify(cleanPhotos, null, 2)}\n`),
      sha: photosSha,
      branch
    })
  });
  const pullRequest = await github(env, "/pulls", {
    method: "POST",
    body: JSON.stringify({
      title: "Update synchronized player profile photos",
      head: branch,
      base,
      body: [
        "## Player profile photo update",
        "",
        "Update the centrally managed player photo library used by public player profiles.",
        "",
        "Images are resized and compressed in the admin interface before submission.",
        "No tournament results, player identities, scoring, or financial records are changed.",
        "",
        "Please review the player-to-photo assignments before merging."
      ].join("\n"),
      maintainer_can_modify: false
    })
  });
  return json({
    ok: true,
    message: "Player photo changes have been submitted for review. They will appear publicly after the PR is merged.",
    pullRequest: { number: pullRequest.number, url: pullRequest.html_url, title: pullRequest.title }
  }, 201, origin, allowedOrigin);
}

async function proposeAliasUpdate(request, env, origin, allowedOrigin) {
  const body = await readJsonBody(request);
  const aliases = body?.aliases;
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) {
    return json({ error: "Aliases must be supplied as a player-to-aliases object." }, 400, origin, allowedOrigin);
  }

  const { base } = repository(env);
  const baseRef = await github(env, `/git/ref/heads/${encodeGitRef(base)}`);
  const { league, sha: leagueSha } = await getLeague(env, baseRef.object.sha);
  const knownPlayers = new Set(league.games.flatMap(game =>
    (game.players || []).map(player => String(player.name || "").trim()).filter(Boolean)
  ));
  const cleanAliases = {};
  const canonicalByLower = new Map([...knownPlayers].map(name => [name.toLocaleLowerCase(), name]));
  const claimed = new Map();

  for (const [canonicalRaw, values] of Object.entries(aliases)) {
    const canonical = canonicalRaw.trim();
    if (!knownPlayers.has(canonical)) {
      return json({ error: `Unknown canonical player: ${canonicalRaw}` }, 400, origin, allowedOrigin);
    }
    if (!Array.isArray(values)) {
      return json({ error: `Aliases for ${canonical} must be an array.` }, 400, origin, allowedOrigin);
    }
    const unique = [];
    for (const raw of values) {
      if (typeof raw !== "string" || !raw.trim() || raw.trim().length > 50) {
        return json({ error: `An alias for ${canonical} is empty or too long.` }, 400, origin, allowedOrigin);
      }
      const alias = raw.trim();
      const key = alias.toLocaleLowerCase();
      if (alias.toLocaleLowerCase() === canonical.toLocaleLowerCase()) {
        return json({ error: `An alias cannot be identical to its canonical name (${canonical}).` }, 400, origin, allowedOrigin);
      }
      if (claimed.has(key) && claimed.get(key) !== canonical) {
        return json({ error: `The alias "${alias}" is assigned to more than one player.` }, 400, origin, allowedOrigin);
      }
      const existingCanonical = canonicalByLower.get(key);
      if (existingCanonical && existingCanonical !== canonical) {
        return json({ error: `"${alias}" is already a canonical player name.` }, 400, origin, allowedOrigin);
      }
      claimed.set(key, canonical);
      if (!unique.some(item => item.toLocaleLowerCase() === key)) unique.push(alias);
    }
    if (unique.length) cleanAliases[canonical] = unique;
  }

  league.aliases = cleanAliases;
  const branch = `admin/player-aliases-${Date.now()}`;
  await github(env, "/git/refs", {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha })
  });
  await github(env, "/contents/league.json", {
    method: "PUT",
    body: JSON.stringify({
      message: "Update league player aliases",
      content: encodeBase64Utf8(`${JSON.stringify(league, null, 2)}\n`),
      sha: leagueSha,
      branch
    })
  });
  const pullRequest = await github(env, "/pulls", {
    method: "POST",
    body: JSON.stringify({
      title: "Update player aliases",
      head: branch,
      base,
      body: [
        "## Player identity update",
        "",
        "Update the league alias map so historical tournament entries can be grouped under the correct player profiles.",
        "",
        "No tournament results, event histories, or financial figures are changed.",
        "",
        "Please review the proposed player-to-alias mappings before merging."
      ].join("\n"),
      maintainer_can_modify: false
    })
  });
  return json({
    ok: true,
    message: "Player alias changes have been submitted for review.",
    pullRequest: { number: pullRequest.number, url: pullRequest.html_url, title: pullRequest.title }
  }, 201, origin, allowedOrigin);
}

async function verifyManagedPullRequest(pr, env) {
  const hash = hashFromPullRequest(pr);
  if (
    pr.state !== "open" ||
    pr.base?.ref !== env.GITHUB_BASE_BRANCH ||
    pr.head?.repo?.full_name !== `${env.GITHUB_OWNER}/${env.GITHUB_REPO}` ||
    !pr.head?.ref?.startsWith("tournament/") ||
    !hash
  ) return null;

  const files = await github(env, `/pulls/${pr.number}/files?per_page=100`);
  if (files.length !== 1 || files[0].filename !== "league.json") return null;

  const { league } = await getLeague(env, pr.head.ref);
  const proposedGame = league.games[league.games.length - 1];
  if (!proposedGame || await sha256(proposedGame) !== hash) return null;

  return { hash, tournament: proposedGame };
}

async function listPending(env, origin, allowedOrigin) {
  const prs = await getOpenPullRequests(env);
  const pending = [];

  for (const pr of prs) {
    try {
      const verified = await verifyManagedPullRequest(pr, env);
      if (!verified) continue;
      pending.push({
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        createdAt: pr.created_at,
        author: pr.user?.login || null,
        hash: verified.hash,
        tournament: verified.tournament
      });
    } catch (error) {
      console.error("Could not verify pending tournament:", pr.number, error);
    }
  }

  const queue = await queueRequest(env, "get");
  if (queue.pending?.status === "submitted" &&
      !pending.some(item => item.number === queue.pending.pullRequest)) {
    await queueRequest(env, "complete", { pullRequest: queue.pending.pullRequest });
  }

  return json({ pending }, 200, origin, allowedOrigin);
}

async function getManagedPullRequest(number, env) {
  if (!Number.isInteger(number) || number < 1) fail("Invalid pull request number.");
  const pr = await github(env, `/pulls/${number}`);
  const verified = await verifyManagedPullRequest(pr, env);
  if (!verified) fail("This is not a valid open tournament submission managed by this API.", 403);
  return { pr, verified };
}

async function approveSubmission(number, env, origin, allowedOrigin) {
  const { pr } = await getManagedPullRequest(number, env);
  const result = await github(env, `/pulls/${number}/merge`, {
    method: "PUT",
    body: JSON.stringify({
      merge_method: "squash",
      commit_title: `Approve tournament: ${pr.title}`,
      expected_head_sha: pr.head.sha
    })
  });
  if (!result.merged) fail("GitHub did not merge the tournament submission.", 409);

  await queueRequest(env, "complete", { pullRequest: number });
  return json({
    ok: true,
    message: "Tournament approved and merged.",
    pullRequest: number,
    mergeCommit: result.sha || null
  }, 200, origin, allowedOrigin);
}

async function rejectSubmission(number, env, origin, allowedOrigin) {
  const { pr } = await getManagedPullRequest(number, env);
  await github(env, `/pulls/${number}`, {
    method: "PATCH",
    body: JSON.stringify({ state: "closed", state_reason: "not_planned" })
  });

  try {
    await github(env, `/git/refs/heads/${encodeGitRef(pr.head.ref)}`, { method: "DELETE" });
  } catch (error) {
    console.warn("Could not delete rejected submission branch:", error);
  }

  await queueRequest(env, "complete", { pullRequest: number });
  return json({
    ok: true,
    message: "Tournament submission rejected.",
    pullRequest: number
  }, 200, origin, allowedOrigin);
}
