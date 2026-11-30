import test from "node:test";
import assert from "node:assert/strict";
import { validateTournament, stableStringify } from "../src/index.js";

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

test("accepts a valid tournament export", () => {
  assert.equal(validateTournament(validTournament()), null);
});

test("rejects an invalid date", () => {
  const game = validTournament();
  game.date = "30-11-2026";
  assert.match(validateTournament(game), /YYYY-MM-DD/);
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
