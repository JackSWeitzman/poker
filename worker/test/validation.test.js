import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import worker, { validateTournament, stableStringify, SubmissionQueue } from "../src/index.js";

function validTournament() {
  return {
    date: "2026-11-30",
    preset: "Custom",
    players: [
      { name: "Jack", place: 1, rebuys: 0, paid: 15 },
      { name: "Cian", place: 2, rebuys: 1, paid: 22.5 }
    ],
    awards: [],
    startedAt: "2026-11-29T21:33:25.591Z",
    endedAt: "2026-11-30T00:10:00.000Z",
    durationMin: 157,
    entries: 3,
    prizePool: 30,
    bountyPool: 0,
    bountyEnvelopes: [],
    settings: { buy: 15 },
    structure: ["100/200", "200/400"],
    events: [{ type: "join", at: 1795988000000, p: "Jack" }]
  };
}

function createQueue() {
  const data = new Map();
  let serial = Promise.resolve();
  const state = {
    storage: {
      get: async key => data.get(key),
      put: async (key, value) => data.set(key, value),
      delete: async key => data.delete(key)
    },
    blockConcurrencyWhile(callback) {
      const result = serial.then(callback);
      serial = result.catch(() => {});
      return result;
    }
  };
  const queue = new SubmissionQueue(state);
  const request = (action, body = {}) => queue.fetch(new Request(
    `https://queue.test/${action}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  ));
  return { request };
}

test("accepts a valid tournament export", () => {
  assert.equal(validateTournament(validTournament()), null);
});

test("rejects malformed date format", () => {
  const game = validTournament();
  game.date = "30-11-2026";
  assert.match(validateTournament(game), /YYYY-MM-DD/);
});

test("rejects impossible calendar dates", () => {
  for (const date of ["2026-02-29", "2026-02-31", "2026-13-01", "2026-04-31"]) {
    const game = validTournament();
    game.date = date;
    assert.match(validateTournament(game), /real date/);
  }
});

test("accepts leap day in a leap year", () => {
  const game = validTournament();
  game.date = "2024-02-29";
  assert.equal(validateTournament(game), null);
});

test("rejects a tournament without player records", () => {
  const game = validTournament();
  game.players = [];
  assert.match(validateTournament(game), /at least two players/);
});

test("rejects a player without a finishing position", () => {
  const game = validTournament();
  game.players[0].place = null;
  assert.match(validateTournament(game), /finishing position/);
});

test("rejects duplicate finishing positions", () => {
  const game = validTournament();
  game.players[1].place = 1;
  assert.match(validateTournament(game), /Duplicate finishing position/);
});

test("requires event history to be an array", () => {
  const game = validTournament();
  game.events = null;
  assert.match(validateTournament(game), /event history/);
});

test("preserves event history without interpreting it", () => {
  const game = validTournament();
  game.events.push({ type: "customFutureEvent", arbitraryField: { value: 123 } });
  assert.equal(validateTournament(game), null);
  assert.equal(game.events.length, 2);
});

test("accepts optional tournament deal and payout metadata", () => {
  const game = validTournament();
  game.payoutSchedule = [20, 10];
  game.deal = {
    method: "icm",
    dealPool: 20,
    contestedPool: 10,
    players: [
      { id: 1, name: "Jack", chips: 80000, amount: 12 },
      { id: 2, name: "Cian", chips: 20000, amount: 8 }
    ],
    sourcePayouts: [20, 10],
    remainingPayouts: [20, 10],
    contestedPayouts: [6, 4],
    agreedAt: "2026-11-30T20:00:00.000Z"
  };
  assert.equal(validateTournament(game), null);
  assert.equal(game.deal.method, "icm");
  assert.deepEqual(game.deal.contestedPayouts, [6, 4]);

  const invalid = JSON.parse(JSON.stringify(game));
  invalid.deal.players[0].amount = 13;
  assert.match(validateTournament(invalid), /Agreed deal amounts must add up/);

  const invalidSchedule = JSON.parse(JSON.stringify(game));
  invalidSchedule.deal = null;
  invalidSchedule.payoutSchedule[0] = 21;
  assert.match(validateTournament(invalidSchedule), /payout schedule must add up exactly/);
});

test("ICM deal helper uses chip counts and the remaining payout schedule", () => {
  const html = readFileSync(new URL("../../poker-night.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(script, "tournament application script should exist");
  const popcount = script.match(/function popcount\([^\n]+/);
  const icm = script.match(/function icmEquities\([^\n]+/);
  assert.ok(popcount && icm, "ICM calculation helpers should exist");
  const calculate = new Function(popcount[0] + ";" + icm[0] + "; return icmEquities;")();
  const headsUp = calculate([80, 20], [70, 30]);
  assert.ok(Math.abs(headsUp[0] - 62) < 1e-9);
  assert.ok(Math.abs(headsUp[1] - 38) < 1e-9);
  const winnerTakeAll = calculate([80, 20], [100, 0]);
  assert.ok(Math.abs(winnerTakeAll[0] - 80) < 1e-9);
  assert.ok(Math.abs(winnerTakeAll[1] - 20) < 1e-9);
  const threeWay = calculate([100, 100, 100], [50, 30, 20]);
  assert.ok(threeWay.every(value => Math.abs(value - 100 / 3) < 1e-9));
});

test("canonical JSON is independent of object key order", () => {
  assert.equal(
    stableStringify({ b: 2, a: 1 }),
    stableStringify({ a: 1, b: 2 })
  );
});

test("canonical JSON preserves array order", () => {
  assert.notEqual(
    stableStringify({ values: [1, 2] }),
    stableStringify({ values: [2, 1] })
  );
});

test("Durable Object grants only one concurrent submission claim", async () => {
  const { request } = createQueue();
  const [first, second] = await Promise.all([
    request("claim", { claimId: "first", hash: "a" }),
    request("claim", { claimId: "second", hash: "b" })
  ]);
  const outcomes = await Promise.all([first.json(), second.json()]);
  assert.equal(outcomes.filter(item => item.claimed).length, 1);
  assert.equal(outcomes.filter(item => !item.claimed).length, 1);
});

test("Durable Object holds a submission claim until it is completed", async () => {
  const { request } = createQueue();
  const claim = await (await request("claim", { claimId: "one", hash: "abc" })).json();
  assert.equal(claim.claimed, true);
  await request("attach", { claimId: "one", pullRequest: 42 });

  const blocked = await (await request("claim", { claimId: "two", hash: "def" })).json();
  assert.equal(blocked.claimed, false);
  assert.equal(blocked.pending.pullRequest, 42);

  await request("complete", { pullRequest: 42 });
  const next = await (await request("claim", { claimId: "two", hash: "def" })).json();
  assert.equal(next.claimed, true);
});

test("Durable Object only allows the matching claim to attach a PR", async () => {
  const { request } = createQueue();
  await request("claim", { claimId: "owner", hash: "abc" });
  const response = await request("attach", { claimId: "intruder", pullRequest: 9 });
  assert.equal(response.status, 409);
});


test("same-origin admin requests are allowed alongside the public site origin", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/health", {
    headers: { Origin: "https://api.example.test" }
  }), { ALLOWED_ORIGIN: "https://jacksweitzman.github.io" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://api.example.test");
});

test("configured public tournament site origin is allowed", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/health", {
    headers: { Origin: "https://jacksweitzman.github.io" }
  }), { ALLOWED_ORIGIN: "https://jacksweitzman.github.io" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://jacksweitzman.github.io");
});

test("unconfigured cross-origin requests are rejected", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/health", {
    headers: { Origin: "https://attacker.example" }
  }), { ALLOWED_ORIGIN: "https://jacksweitzman.github.io" });
  assert.equal(response.status, 403);
});


test("admin dashboard is not served without administrator authentication", async () => {
  let assetRequested = false;
  const response = await worker.fetch(new Request("https://api.example.test/admin", {
    method: "GET"
  }), {
    ASSETS: { fetch: async () => {
      assetRequested = true;
      return new Response("admin dashboard");
    }}
  });
  assert.equal(response.status, 401);
  assert.equal(assetRequested, false);
});

test("admin route serves the bundled dashboard asset after authentication", async () => {
  let requestedPath = "";
  const response = await worker.fetch(new Request("https://api.example.test/admin", {
    method: "GET",
    headers: { Authorization: "Bearer test-admin-key" }
  }), {
    ADMIN_API_KEY: "test-admin-key",
    ASSETS: { fetch: async request => {
      requestedPath = new URL(request.url).pathname;
      return new Response("admin dashboard", { status: 200 });
    }}
  });
  assert.equal(response.status, 200);
  assert.equal(requestedPath, "/admin.html");
  assert.equal(await response.text(), "admin dashboard");
});


test("player identity administration API requires administrator authentication", async () => {
  for (const [path, method] of [["/admin/league", "GET"], ["/admin/aliases", "POST"]]) {
    const response = await worker.fetch(new Request("https://api.example.test" + path, {
      method,
      headers: method === "POST" ? { "Content-Type": "application/json" } : {},
      body: method === "POST" ? JSON.stringify({ aliases: {} }) : undefined
    }), {});
    assert.equal(response.status, 401);
  }
});

test("historical tournament administration endpoints require administrator authentication", async () => {
  const list = await worker.fetch(new Request("https://api.example.test/admin/tournaments"), {});
  assert.equal(list.status, 401);

  const update = await worker.fetch(new Request("https://api.example.test/admin/tournaments/0", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ originalHash: "a".repeat(64), tournament: validTournament() })
  }), {});
  assert.equal(update.status, 401);
});

test("tournament page inline JavaScript parses", () => {
  const html = readFileSync(new URL("../../poker-night.html", import.meta.url), "utf8");
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(match, "poker-night.html should contain its application script");
  assert.doesNotThrow(() => new Script(match[1], { filename: "poker-night.html" }));
});

test("administrator dashboard inline JavaScript parses", () => {
  const html = readFileSync(new URL("../public/admin.html", import.meta.url), "utf8");
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(match, "admin.html should contain its dashboard script");
  assert.doesNotThrow(() => new Script(match[1], { filename: "admin.html" }));
});


test("browser-facing pages do not contain backend credentials", () => {
  const tournament = readFileSync(new URL("../../poker-night.html", import.meta.url), "utf8");
  const admin = readFileSync(new URL("../public/admin.html", import.meta.url), "utf8");
  for (const source of [tournament, admin]) {
    assert.doesNotMatch(source, /GITHUB_TOKEN|ADMIN_API_KEY|TURNSTILE_SECRET_KEY/);
  }
});
