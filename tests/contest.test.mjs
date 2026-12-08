import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import Contest from '../js/contest.js';
import Rules from '../js/rules.js';

const friday = Date.parse('2026-12-04T00:00:00Z');
const sunday = Date.parse('2026-12-06T23:59:59Z');
const monday = Date.parse('2026-12-07T00:00:00Z');

function finish(now) {
  const cfg = Contest.config(now);
  let state = Rules.createGame(cfg);
  const initHash = Rules.hashState(state);
  const commands = [];
  while (!state.terminal && commands.length < cfg.moveLimit) {
    const action = Rules.legalActions(state).find(candidate => candidate.r === 3 && candidate.c === 2)
      ?? Rules.legalActions(state)[0];
    const command = { type: 'pop', r: action.r, c: action.c, id: 'test-' + commands.length, atMs: (commands.length + 1) * 300 };
    const next = Rules.applyCommand(state, command);
    assert.equal(next.ok, true);
    commands.push(command);
    state = next.state;
  }
  assert.equal(state.moves, 16);
  assert.ok(state.score.bombBonus >= 400);
  return {
    score: state.score.total,
    evidence: {
      schema: 1, contentVersion: cfg.version, cfgId: cfg.id, seed: cfg.seed,
      initHash, commands, finalHash: Rules.hashState(state),
    },
  };
}

test('the contest shares one playable wall through Sunday and closes at midnight UTC', () => {
  assert.deepEqual(Contest.config(friday), Contest.config(sunday));
  assert.equal(Contest.config(monday), null);
  assert.equal(Contest.windowAt(monday).next, friday + 7 * 86_400_000);
  const { evidence, score } = finish(sunday);
  assert.equal(Contest.verifiedScore(sunday, evidence), score);
  assert.equal(Contest.verifiedScore(monday, evidence), null);
  assert.equal(Contest.verifiedScore(sunday, { ...evidence, finalHash: 'forged' }), null);
});

test('the platform handler replays contest submissions and writes only the contest board', () => {
  const runtime = vm.createContext({});
  for (const source of ['js/rng.js', 'js/rules.js', 'js/content.js', 'js/contest.js', 'tools/score-handler.js']) {
    vm.runInContext(readFileSync(new URL('../' + source, import.meta.url), 'utf8'), runtime);
  }
  const { evidence, score } = finish(friday);
  const submit = (submitted, now = friday) => runtime.game.onPlayerMessage({
    now,
    message: { from: 'player', data: { type: 'result', evidence, scores: { 'bomb-weekend': submitted, 'high-score': submitted } } },
  }).scores;
  assert.deepEqual(JSON.parse(JSON.stringify(submit(score))), { 'bomb-weekend': { player: score } });
  assert.deepEqual(Object.keys(submit(score + 1)), []);
  assert.deepEqual(Object.keys(submit(score, monday)), []);
});
