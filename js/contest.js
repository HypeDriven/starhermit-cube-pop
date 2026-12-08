/* A shared Friday–Sunday wall, with the same rules on the client and server. */
(function (root, factory) {
  var node = typeof module === 'object' && module.exports;
  var api = factory(node ? require('./rng.js') : root.CPRNG,
    node ? require('./rules.js') : root.CPRules,
    node ? require('./content.js') : root.CPContent);
  if (node) module.exports = api;
  else root.CPContest = api;
})(typeof self !== 'undefined' ? self : this, function (RNG, Rules, Content) {
  'use strict';

  var DAY = 86400000;
  var BOARD_KEY = 'bomb-weekend';

  function windowAt(nowMs) {
    var day = Math.floor(nowMs / DAY);
    // Unix day zero was Thursday. Find the latest Friday at midnight UTC.
    var sinceFriday = ((day - 1) % 7 + 7) % 7;
    var startsAt = (day - sinceFriday) * DAY;
    var endsAt = startsAt + 3 * DAY;
    return { opens: startsAt, closes: endsAt, next: startsAt + 7 * DAY, active: nowMs < endsAt };
  }

  function config(nowMs) {
    var window = windowAt(nowMs);
    if (!window.active) return null;
    var key = 'bomb-weekend-' + Math.floor(window.opens / DAY);
    return {
      id: key, version: Content.CONTENT_VERSION, kind: 'contest',
      name: 'Bomb Weekend', seed: RNG.hashString(key), contestStart: window.opens,
      board: { rows: 7, cols: 7 }, colors: 4, goals: {}, minGroup: 2,
      rocketAt: 5, bombAt: 7, moveLimit: 16, timeLimitSec: 75,
      par: null, mechanics: { undo: false, hint: false }, endless: null,
      scoreOnly: true, bombBlastBonus: 200, fusion: true,
      boardSetup: { specials: [
        { r: 1, c: 2, s: Rules.S_BOMB }, { r: 3, c: 2, s: Rules.S_ROCKET_V },
        { r: 5, c: 2, s: Rules.S_BOMB }, { r: 4, c: 5, s: Rules.S_BOMB }
      ] },
      theme: 'daybreak'
    };
  }

  function verifiedScore(nowMs, envelope) {
    var cfg = config(nowMs);
    if (!cfg || !envelope || envelope.schema !== 1 || envelope.contentVersion !== cfg.version
      || envelope.cfgId !== cfg.id || envelope.seed !== cfg.seed
      || !Array.isArray(envelope.commands) || envelope.commands.length > 48) return null;
    var state = Rules.createGame(cfg);
    if (Rules.hashState(state) !== envelope.initHash) return null;
    var previousMs = 0;
    var seen = Object.create(null);
    for (var i = 0; i < envelope.commands.length; i++) {
      var command = envelope.commands[i];
      if (Rules.validateCommandShape(command) || (command.type !== 'pop' && command.type !== 'tick')
        || !Number.isFinite(command.atMs) || command.atMs < previousMs
        || command.atMs > cfg.timeLimitSec * 1000 + 1000 || (command.id && seen[command.id])) return null;
      if (command.id) seen[command.id] = true;
      var result = Rules.applyCommand(state, command);
      if (!result.ok) return null;
      state = result.state;
      previousMs = command.atMs;
    }
    return state.moves > 0 && previousMs >= 50 * (state.moves - 1)
      && state.terminal && Rules.hashState(state) === envelope.finalHash
      ? state.score.total : null;
  }

  return { BOARD_KEY: BOARD_KEY, windowAt: windowAt, config: config, verifiedScore: verifiedScore };
});
