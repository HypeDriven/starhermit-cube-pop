/* Cube Pop — pure deterministic rules engine.
 * No rendering, no DOM, no Date.now(): every transition derives from
 * (state, command) only. Usable from browser (window.CPRules) and Node.
 *
 * Core loop: tap a connected group (4-way) of matching cubes to pop it.
 * Groups of 5+ leave a directional rocket behind; groups of 8+ leave a
 * radial bomb. Tapping a special fires it; blasts trigger further
 * specials (chains). Cleared cubes fall, columns refill from the top,
 * and popped colors fill the level goals. You lose by running out of
 * moves or time; the board reshuffles itself before it can deadlock.
 */
(function (root, factory) {
  var RNG = (typeof module === 'object' && module.exports) ? require('./rng.js') : root.CPRNG;
  var api = factory(RNG);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CPRules = api;
})(typeof self !== 'undefined' ? self : this, function (RNG) {
  'use strict';

  var STATE_VERSION = 1;

  var S_NONE = 0, S_ROCKET_H = 1, S_ROCKET_V = 2, S_BOMB = 3;

  var POP_PT = 10;          // per cube cleared, by group or blast
  var GROUP_PT = 15;        // first cube beyond the minimum group size; each further cube adds GROUP_STEP more
  var GROUP_STEP = 5;
  var ROCKET_PT = 150;      // creating a rocket
  var BOMB_PT = 400;        // creating a bomb
  var CHAIN_PT = 75;        // per extra special fired in one move
  var MOVE_PT = 25;         // win bonus per unused move (move-limited levels)
  var TIME_PT_PER_SEC = 5;  // win bonus per second under par
  var WAVE_PT = 100;        // endless: per completed wave, scaled by wave no.

  var TERMINAL = {
    GOALS: 'goals-complete',
    MOVES: 'move-limit',
    TIME: 'time-up',
    BLOCKED: 'board-blocked',
    RESIGN: 'resigned'
  };

  var INVALID = {
    ENDED: 'game-ended',
    BAD_CMD: 'unknown-command',
    BAD_SHAPE: 'malformed-command',
    BAD_LOC: 'bad-location',
    EMPTY: 'empty-cell',
    BLOCKED: 'blocked-cell',
    TOO_SMALL: 'group-too-small'
  };

  // ---------- helpers ----------

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // Stable stringify: object keys sorted recursively → canonical hashing.
  function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) {
      var out = '[';
      for (var i = 0; i < v.length; i++) out += (i ? ',' : '') + stableStringify(v[i]);
      return out + ']';
    }
    var keys = Object.keys(v).sort(), s = '{';
    for (var k = 0; k < keys.length; k++) {
      s += (k ? ',' : '') + JSON.stringify(keys[k]) + ':' + stableStringify(v[keys[k]]);
    }
    return s + '}';
  }

  function hashState(state) {
    var copy = clone(state);
    delete copy.events;
    return RNG.hashString(stableStringify(copy));
  }

  function inBounds(state, r, c) {
    return Number.isInteger(r) && Number.isInteger(c) &&
      r >= 0 && r < state.cfg.board.rows && c >= 0 && c < state.cfg.board.cols;
  }

  // Actual grid extent (fixture grids may be smaller than cfg.board).
  function gridRows(state) { return state.grid.length; }
  function gridCols(state) { return state.grid[0] ? state.grid[0].length : 0; }
  function cellAt(state, r, c) {
    var row = state.grid[r];
    return row ? (row[c] === undefined ? null : row[c]) : null;
  }

  function key(r, c) { return r + ':' + c; }

  function neighbors(r, c) {
    return [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]];
  }

  function obstacleAt(s, r, c) {
    return s.obstacles && s.obstacles[r] ? s.obstacles[r][c] : null;
  }

  function matchable(s, r, c, cell) {
    return cell && cell.s === S_NONE && !cell.drop && !obstacleAt(s, r, c);
  }

  // Flood fill: 4-way connected cells of the same color. Specials never
  // join groups — they are fired by tapping them directly.
  function groupAt(state, r, c) {
    if (!inBounds(state, r, c)) return [];
    var cell = cellAt(state, r, c);
    if (!matchable(state, r, c, cell)) return [];
    var color = cell.c;
    var seen = {}, out = [], stack = [[r, c]];
    seen[key(r, c)] = true;
    while (stack.length) {
      var p = stack.pop(), pr = p[0], pc = p[1];
      out.push({ r: pr, c: pc });
      var nb = neighbors(pr, pc);
      for (var i = 0; i < nb.length; i++) {
        var nr = nb[i][0], nc = nb[i][1], k = key(nr, nc);
        if (seen[k] || !inBounds(state, nr, nc)) continue;
        var n = cellAt(state, nr, nc);
        if (matchable(state, nr, nc, n) && n.c === color) {
          seen[k] = true;
          stack.push([nr, nc]);
        }
      }
    }
    return out;
  }

  // ---------- game creation ----------

  // cfg: { id, version, kind, seed, board:{rows,cols}, colors,
  //        goals:{colorIdx:count}, minGroup, rocketAt, bombAt,
  //        moveLimit, timeLimitSec, par:{moves,timeSec}|null,
  //        mechanics:{undo,hint}, endless:null|{moveBank,movesPerWave} }
  function createGame(cfg) {
    var seed = cfg.seed >>> 0;
    var rng = RNG.derive(seed, RNG.STREAM_RULES);
    var rows = cfg.board.rows, cols = cfg.board.cols;

    var state = {
      v: STATE_VERSION,
      cfg: clone(cfg),
      seed: seed,
      rngState: 0,
      tick: 0,
      grid: [],
      goals: {},
      score: { pops: 0, cubes: 0, popPoints: 0, groupBonus: 0, specialBonus: 0,
               chainBonus: 0, moveBonus: 0, timeBonus: 0, waveBonus: 0,
               bestGroup: 0, specialsMade: 0, chainsBest: 0, waves: 0, total: 0 },
      moves: 0,
      elapsedMs: 0,
      wave: 1,
      moveBank: cfg.endless ? cfg.endless.moveBank : null,
      terminal: null,
      events: []
    };
    for (var g in cfg.goals) state.goals[g] = 0;

    var r, c, row;
    for (r = 0; r < rows; r++) {
      row = [];
      for (c = 0; c < cols; c++) row.push({ c: rng.int(cfg.colors), s: S_NONE });
      state.grid.push(row);
    }
    state.rngState = rng.state;
    if (cfg.objectives) {
      state.objectives = {};
      Object.keys(cfg.objectives).forEach(function (kind) { state.objectives[kind] = 0; });
    }
    if (cfg.bombBlastBonus) state.score.bombBonus = 0;
    if (cfg.boardSetup) setupBoard(state, cfg.boardSetup);
    guaranteeMove(state); // a fresh board must offer at least one action
    if (cfg.boardSetup && !hasLegalAction(state)) {
      state.terminal = { reason: TERMINAL.BLOCKED, won: false };
    }
    return state;
  }

  function setupBoard(s, setup) {
    function check(p) {
      if (!inBounds(s, p.r, p.c)) throw new RangeError('Board setup cell is outside the wall');
    }
    var occupied = {};
    function reserve(p) {
      check(p);
      var id = key(p.r, p.c);
      if (occupied[id]) throw new Error('Conflicting board setup placements at ' + id);
      occupied[id] = true;
    }
    (setup.cells || []).forEach(function (p) {
      check(p);
      if (!Number.isInteger(p.color) || p.color < 0 || p.color >= s.cfg.colors) {
        throw new RangeError('Board setup color is outside the palette');
      }
      s.grid[p.r][p.c].c = p.color;
    });
    (setup.gaps || []).forEach(function (p) {
      reserve(p);
      s.grid[p.r][p.c] = null;
    });
    (setup.drops || []).forEach(function (p) {
      reserve(p);
      s.grid[p.r][p.c].drop = true;
    });
    (setup.specials || []).forEach(function (p) {
      reserve(p);
      if (p.s !== S_ROCKET_H && p.s !== S_ROCKET_V && p.s !== S_BOMB) {
        throw new RangeError('Unknown starting special');
      }
      s.grid[p.r][p.c].s = p.s;
    });
    if (setup.obstacles && setup.obstacles.length) {
      s.obstacles = s.grid.map(function (row) {
        return row.map(function () { return null; });
      });
      setup.obstacles.forEach(function (p) {
        reserve(p);
        var kinds = ['cover', 'lock', 'box', 'spill'];
        if (kinds.indexOf(p.kind) === -1) throw new RangeError('Unknown obstacle');
        var hp = p.hp == null ? (p.kind === 'lock' || p.kind === 'box' ? 2 : 1) : p.hp;
        if (!Number.isInteger(hp) || hp < 1) throw new RangeError('Obstacle health must be positive');
        s.obstacles[p.r][p.c] = { kind: p.kind, hp: hp };
        if (p.kind === 'box' || p.kind === 'spill') s.grid[p.r][p.c] = null;
      });
    }
  }

  // ---------- legality ----------

  function checkPop(state, r, c) {
    if (state.terminal) return INVALID.ENDED;
    if (!inBounds(state, r, c)) return INVALID.BAD_LOC;
    var cell = cellAt(state, r, c);
    if (obstacleAt(state, r, c) || (cell && cell.drop)) return INVALID.BLOCKED;
    if (!cell) return INVALID.EMPTY;
    if (cell.s !== S_NONE) return null; // firing a special is always legal
    var min = state.cfg.minGroup || 2;
    if (groupAt(state, r, c).length < min) return INVALID.TOO_SMALL;
    return null;
  }

  // Every poppable cell: specials plus members of legal groups.
  function legalActions(state) {
    if (state.terminal) return [];
    var out = [];
    var rows = gridRows(state), cols = gridCols(state);
    var counted = {};
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var cell = cellAt(state, r, c);
        if (!cell || cell.drop || obstacleAt(state, r, c)) continue;
        if (cell.s !== S_NONE) {
          out.push({ r: r, c: c, kind: 'fire', special: cell.s, size: 1 });
        } else if (!counted[key(r, c)]) {
          var grp = groupAt(state, r, c);
          for (var i = 0; i < grp.length; i++) counted[key(grp[i].r, grp[i].c)] = true;
          if (grp.length >= (state.cfg.minGroup || 2)) {
            for (var j = 0; j < grp.length; j++)
              out.push({ r: grp[j].r, c: grp[j].c, kind: 'pop', size: grp.length });
          }
        }
      }
    }
    return out;
  }

  function hasLegalAction(state) {
    var rows = gridRows(state), cols = gridCols(state);
    for (var r = 0; r < rows; r++)
      for (var c = 0; c < cols; c++) {
        var cell = cellAt(state, r, c);
        if (!cell || cell.drop || obstacleAt(state, r, c)) continue;
        if (cell.s !== S_NONE) return true;
        if (groupAt(state, r, c).length >= (state.cfg.minGroup || 2)) return true;
      }
    return false;
  }

  // ---------- resolution ----------

  function blastCells(state, r, c, special) {
    var rows = gridRows(state), cols = gridCols(state);
    var out = [], i, rr, cc;
    if (special === S_ROCKET_H) {
      for (i = 0; i < cols; i++) out.push({ r: r, c: i });
    } else if (special === S_ROCKET_V) {
      for (i = 0; i < rows; i++) out.push({ r: i, c: c });
    } else { // S_BOMB: radial 3×3
      for (rr = r - 1; rr <= r + 1; rr++)
        for (cc = c - 1; cc <= c + 1; cc++)
          if (rr >= 0 && rr < rows && cc >= 0 && cc < cols) out.push({ r: rr, c: cc });
    }
    return out;
  }

  function countGoal(s, color) {
    if (s.cfg.goals[color] != null) s.goals[color] = (s.goals[color] || 0) + 1;
  }

  function countObjective(s, kind) {
    if (s.cfg.objectives && s.cfg.objectives[kind] != null) s.objectives[kind]++;
  }

  function goalsComplete(s) {
    if (s.cfg.scoreOnly) return false;
    for (var g in s.cfg.goals) if ((s.goals[g] || 0) < s.cfg.goals[g]) return false;
    if (s.cfg.objectives) {
      for (var kind in s.cfg.objectives) {
        if ((s.objectives[kind] || 0) < s.cfg.objectives[kind]) return false;
      }
      if (s.cfg.objectives.spill != null && s.obstacles && s.obstacles.some(function (row) {
        return row.some(function (obstacle) { return obstacle && obstacle.kind === 'spill'; });
      })) return false;
    }
    return true;
  }

  function applyCommand(state, cmd) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
      return { ok: false, reason: INVALID.BAD_SHAPE, state: state, events: [] };
    }
    if (cmd.type === 'resign') {
      if (state.terminal) return { ok: false, reason: INVALID.ENDED, state: state, events: [] };
      var ns = clone(state);
      ns.tick++;
      ns.terminal = { reason: TERMINAL.RESIGN, won: false };
      ns.events = [{ type: 'lose', reason: TERMINAL.RESIGN }];
      finalizeScore(ns);
      return { ok: true, state: ns, events: ns.events };
    }
    if (cmd.type !== 'pop' && cmd.type !== 'tick') {
      return { ok: false, reason: INVALID.BAD_CMD, state: state, events: [] };
    }
    if (cmd.type === 'tick') {
      // Clock advance: lets a time limit expire without a pop. No board change.
      if (state.terminal) return { ok: false, reason: INVALID.ENDED, state: state, events: [] };
      var ts = clone(state);
      ts.events = [];
      ts.tick++;
      if (typeof cmd.atMs === 'number' && isFinite(cmd.atMs) && cmd.atMs >= 0)
        ts.elapsedMs = Math.floor(cmd.atMs / 100) * 100;
      if (ts.cfg.timeLimitSec && ts.elapsedMs >= ts.cfg.timeLimitSec * 1000) {
        ts.terminal = { reason: TERMINAL.TIME, won: false };
        ts.events.push({ type: 'lose', reason: TERMINAL.TIME });
        finalizeScore(ts);
      }
      return { ok: true, state: ts, events: ts.events };
    }
    var reason = checkPop(state, cmd.r, cmd.c);
    if (reason) return { ok: false, reason: reason, state: state, events: [] };

    var s = clone(state);
    s.events = [];
    s.tick++;
    s.moves++;
    if (typeof cmd.atMs === 'number' && isFinite(cmd.atMs) && cmd.atMs >= 0) {
      s.elapsedMs = Math.floor(cmd.atMs / 100) * 100; // quantized, replay-safe
    }
    var rng = RNG.create(s.rngState);
    var cfg = s.cfg;
    var cleared = {}; // key -> {r,c,color}
    var fired = {};   // specials already detonated this move
    var chain = 0;
    var boardSetup = Boolean(cfg.boardSetup);
    var advancedBlast = boardSetup || cfg.fusion || cfg.bombBlastBonus;
    var directHits = {};

    var cell = cellAt(s, cmd.r, cmd.c);

    if (cell.s !== S_NONE) {
      if (advancedBlast) {
        chain = detonateAdvanced(s, cmd.r, cmd.c, cleared, directHits);
      } else {
        fired[key(cmd.r, cmd.c)] = true;
        detonate(s, cmd.r, cmd.c, cell.s, cleared, fired, function () { chain++; });
        countGoal(s, cell.c);
        s.score.cubes++;
        s.score.popPoints += POP_PT;
      }
      s.events.push({ type: 'fire', special: cell.s, r: cmd.r, c: cmd.c, color: cell.c });
    } else {
      // Tapped a group.
      var grp = groupAt(s, cmd.r, cmd.c);
      var n = grp.length;
      var makeS = S_NONE;
      if (n >= (cfg.bombAt || 99)) makeS = S_BOMB;
      else if (n >= (cfg.rocketAt || 99)) {
        // Orientation from the group's silhouette: taller → column rocket.
        var minR = 99, maxR = -1, minC = 99, maxC = -1;
        for (var gi = 0; gi < n; gi++) {
          minR = Math.min(minR, grp[gi].r); maxR = Math.max(maxR, grp[gi].r);
          minC = Math.min(minC, grp[gi].c); maxC = Math.max(maxC, grp[gi].c);
        }
        var tall = (maxR - minR) - (maxC - minC);
        makeS = tall > 0 ? S_ROCKET_V : S_ROCKET_H; // symmetric silhouettes fire row rockets
      }
      for (var i = 0; i < n; i++) {
        if (makeS !== S_NONE && grp[i].r === cmd.r && grp[i].c === cmd.c) continue; // stays as the special
        cleared[key(grp[i].r, grp[i].c)] = { r: grp[i].r, c: grp[i].c, color: cell.c };
        countGoal(s, cell.c);
      }
      var popped = makeS !== S_NONE ? n - 1 : n;
      s.score.pops++;
      s.score.cubes += popped;
      s.score.bestGroup = Math.max(s.score.bestGroup, n);
      s.score.popPoints += popped * POP_PT;
      var extra = Math.max(0, n - (cfg.minGroup || 2));
      s.score.groupBonus += extra * GROUP_PT + GROUP_STEP * extra * (extra - 1) / 2;
      if (makeS !== S_NONE) {
        s.grid[cmd.r][cmd.c] = { c: cell.c, s: makeS };
        s.score.specialsMade++;
        if (makeS !== S_BOMB) countObjective(s, 'rocket');
        s.score.specialBonus += makeS === S_BOMB ? BOMB_PT : ROCKET_PT;
        s.events.push({ type: 'special-create', special: makeS, r: cmd.r, c: cmd.c, color: cell.c, size: n });
      }
      s.events.push({ type: 'pop', r: cmd.r, c: cmd.c, color: cell.c, size: n,
        cells: grp.filter(function (p) { return cleared[key(p.r, p.c)]; }) });
    }
    if (chain > 0) {
      s.score.chainBonus += chain * CHAIN_PT;
      s.score.chainsBest = Math.max(s.score.chainsBest, chain + 1);
      s.events.push({ type: 'chain', count: chain + 1 });
    }

    var spillHit = s.obstacles && damageObstacles(s, cleared, directHits);

    // Remove cleared cubes.
    var clearedList = [];
    for (var k in cleared) clearedList.push(cleared[k]);
    for (var ci = 0; ci < clearedList.length; ci++) {
      var p = clearedList[ci];
      if (s.grid[p.r]) s.grid[p.r][p.c] = null;
    }
    if (cell.s !== S_NONE) s.grid[cmd.r][cmd.c] = null; // the fired special consumed itself
    if (boardSetup) settleBoard(s, rng, spillHit);

    // Gravity: compact each column downward (row index grows downward,
    // row 0 is the top), then refill the gaps from above.
    var falls = [], refills = [];
    var rows = gridRows(s), cols = gridCols(s);
    for (var c = 0; !boardSetup && c < cols; c++) {
      var write = rows - 1;
      for (var r = rows - 1; r >= 0; r--) {
        if (s.grid[r][c]) {
          if (write !== r) {
            s.grid[write][c] = s.grid[r][c];
            s.grid[r][c] = null;
            falls.push({ fromR: r, fromC: c, toR: write, toC: c });
          }
          write--;
        }
      }
      for (var f = write; f >= 0; f--) {
        var nc = { c: rng.int(cfg.colors), s: S_NONE };
        s.grid[f][c] = nc;
        refills.push({ r: f, c: c, color: nc.c });
      }
    }
    if (falls.length) s.events.push({ type: 'fall', moves: falls });
    if (refills.length) s.events.push({ type: 'refill', cells: refills });

    s.rngState = rng.state;

    // Terminal: goals first, then limits.
    if (goalsComplete(s)) {
      if (cfg.endless) {
        s.wave++;
        s.score.waves++;
        s.score.waveBonus += WAVE_PT * s.wave;
        s.moveBank += cfg.endless.movesPerWave;
        var types = [];
        for (var t = 0; t < cfg.colors; t++) types.push(t);
        rng.shuffle(types);
        var nGoals = Math.min(cfg.colors, 2 + Math.floor(s.wave / 3));
        s.goals = {}; cfg.goals = {};
        for (var w = 0; w < nGoals; w++) {
          cfg.goals[types[w]] = 4 + s.wave * 2;
          s.goals[types[w]] = 0;
        }
        s.rngState = rng.state;
        s.events.push({ type: 'wave', wave: s.wave, goals: clone(cfg.goals), moveBank: s.moveBank });
      } else {
        s.terminal = { reason: TERMINAL.GOALS, won: true };
        if (cfg.moveLimit && s.moves < cfg.moveLimit)
          s.score.moveBonus = (cfg.moveLimit - s.moves) * MOVE_PT;
        if (cfg.par && cfg.par.timeSec && s.elapsedMs > 0 && s.elapsedMs < cfg.par.timeSec * 1000)
          s.score.timeBonus = Math.floor((cfg.par.timeSec * 1000 - s.elapsedMs) / 1000) * TIME_PT_PER_SEC;
        s.events.push({ type: 'win', reason: TERMINAL.GOALS });
      }
    }
    if (!s.terminal) {
      var outOfMoves = cfg.endless
        ? (s.moveBank - s.moves) <= 0
        : (cfg.moveLimit && s.moves >= cfg.moveLimit);
      if (outOfMoves) {
        s.terminal = { reason: TERMINAL.MOVES, won: false };
        s.events.push({ type: 'lose', reason: TERMINAL.MOVES });
      }
    }
    if (!s.terminal && cfg.timeLimitSec && s.elapsedMs >= cfg.timeLimitSec * 1000) {
      s.terminal = { reason: TERMINAL.TIME, won: false };
      s.events.push({ type: 'lose', reason: TERMINAL.TIME });
    }

    // Deadlock guard: no legal action → reshuffle the whole board until
    // one exists. This proves the absence of soft locks.
    if (!s.terminal && !hasLegalAction(s)) {
      guaranteeMove(s);
      if (boardSetup && !hasLegalAction(s)) {
        s.terminal = { reason: TERMINAL.BLOCKED, won: false };
        s.events.push({ type: 'lose', reason: TERMINAL.BLOCKED });
      } else {
        s.events.push({ type: 'shuffle' });
      }
    }

    if (s.terminal) finalizeScore(s);
    return { ok: true, state: s, events: s.events };
  }

  function fuseCells(s, a, b) {
    var rocket = a.s === S_BOMB ? b : a;
    var cells = blastCells(s, a.r, a.c, a.s).concat(blastCells(s, b.r, b.c, b.s));
    for (var d = -1; d <= 1; d += 2) {
      var rr = rocket.r + (rocket.s === S_ROCKET_H ? d : 0);
      var cc = rocket.c + (rocket.s === S_ROCKET_V ? d : 0);
      if (inBounds(s, rr, cc)) cells = cells.concat(blastCells(s, rr, cc, rocket.s));
    }
    var seen = {};
    return cells.filter(function (p) {
      var id = key(p.r, p.c);
      if (seen[id]) return false;
      seen[id] = true;
      return true;
    });
  }

  function detonateAdvanced(s, r, c, cleared, directHits) {
    var scheduled = {}, queue = [], count = 0;

    function add(p, special) {
      scheduled[key(p.r, p.c)] = true;
      queue.push({ r: p.r, c: p.c, s: special });
    }
    function clear(p) {
      var id = key(p.r, p.c);
      if (cleared[id]) return;
      var target = cellAt(s, p.r, p.c);
      cleared[id] = { r: p.r, c: p.c, color: target.c };
      countGoal(s, target.c);
      s.score.cubes++;
      s.score.popPoints += POP_PT;
    }
    function fire(p, cells) {
      clear(p);
      count++;
      if (p.s === S_BOMB && s.cfg.bombBlastBonus) s.score.bombBonus += s.cfg.bombBlastBonus;
      s.events.push({ type: 'blast', special: p.s, r: p.r, c: p.c, cells: cells });
    }

    add({ r: r, c: c }, cellAt(s, r, c).s);
    for (var n = 0; n < queue.length; n++) {
      var p = queue[n];
      var cells = blastCells(s, p.r, p.c, p.s);
      fire(p, cells);
      if (s.cfg.fusion) {
        for (var j = 0; j < cells.length; j++) {
          var q = cells[j], target = cellAt(s, q.r, q.c), id = key(q.r, q.c);
          if (!target || target.s === S_NONE || scheduled[id] || obstacleAt(s, q.r, q.c)) continue;
          if ((p.s === S_BOMB) === (target.s === S_BOMB)) continue;
          var partner = { r: q.r, c: q.c, s: target.s };
          scheduled[id] = true;
          fire(partner, blastCells(s, q.r, q.c, partner.s));
          cells = fuseCells(s, p, partner);
          s.events.push({ type: 'fusion', r: p.r, c: p.c, otherR: q.r, otherC: q.c, cells: cells });
          break;
        }
      }
      cells.forEach(function (hit) {
        var id = key(hit.r, hit.c);
        if (obstacleAt(s, hit.r, hit.c)) {
          directHits[id] = true;
          return;
        }
        var target = cellAt(s, hit.r, hit.c);
        if (!target || target.drop || cleared[id]) return;
        if (target.s === S_NONE) clear(hit);
        else if (!scheduled[id]) add(hit, target.s);
      });
    }
    return count - 1;
  }

  function damageObstacles(s, cleared, directHits) {
    var adjacent = {}, spillHit = false;
    Object.keys(cleared).forEach(function (id) {
      var p = cleared[id];
      neighbors(p.r, p.c).forEach(function (nb) { adjacent[key(nb[0], nb[1])] = true; });
    });
    s.obstacles.forEach(function (row, r) {
      row.forEach(function (obstacle, c) {
        if (!obstacle) return;
        var id = key(r, c);
        if (!adjacent[id] && (obstacle.kind === 'lock' || !directHits[id])) return;
        if (obstacle.kind === 'spill') spillHit = true;
        obstacle.hp--;
        s.events.push({ type: 'obstacle-hit', r: r, c: c, kind: obstacle.kind, hp: obstacle.hp });
        if (obstacle.hp === 0) {
          row[c] = null;
          countObjective(s, obstacle.kind);
        }
      });
    });
    return spillHit;
  }

  function growSpill(s) {
    if (!s.obstacles) return;
    for (var r = 0; r < gridRows(s); r++) {
      for (var c = 0; c < gridCols(s); c++) {
        var obstacle = obstacleAt(s, r, c);
        if (!obstacle || obstacle.kind !== 'spill') continue;
        var nb = neighbors(r, c);
        for (var i = 0; i < nb.length; i++) {
          var nr = nb[i][0], nc = nb[i][1];
          if (!inBounds(s, nr, nc) || obstacleAt(s, nr, nc) || cellAt(s, nr, nc)) continue;
          s.obstacles[nr][nc] = { kind: 'spill', hp: 1 };
          s.events.push({ type: 'spill-grow', r: nr, c: nc, fromR: r, fromC: c });
          return;
        }
      }
    }
  }

  function settleBoard(s, rng, spillHit) {
    var rows = gridRows(s), cols = gridCols(s), falls = [], refills = [];
    for (var c = 0; c < cols; c++) {
      var write = rows - 1;
      for (var r = rows - 1; r >= 0; r--) {
        if (obstacleAt(s, r, c)) {
          write = r - 1;
          continue;
        }
        var cell = s.grid[r][c];
        if (!cell) continue;
        if (write !== r) {
          s.grid[write][c] = cell;
          s.grid[r][c] = null;
          falls.push({ fromR: r, fromC: c, toR: write, toC: c });
        }
        if (cell.drop && write === rows - 1) {
          s.grid[write][c] = null;
          countObjective(s, 'drop');
          s.events.push({ type: 'drop', r: write, c: c });
        } else {
          write--;
        }
      }
    }
    if (falls.length) s.events.push({ type: 'fall', moves: falls });
    if (!spillHit) growSpill(s);
    for (var cc = 0; cc < cols; cc++) {
      for (var rr = rows - 1; rr >= 0; rr--) {
        if (s.grid[rr][cc] || obstacleAt(s, rr, cc)) continue;
        var color = rng.int(s.cfg.colors);
        s.grid[rr][cc] = { c: color, s: S_NONE };
        refills.push({ r: rr, c: cc, color: color });
      }
    }
    if (refills.length) s.events.push({ type: 'refill', cells: refills });
  }

  function rescueBoard(s) {
    var rng = RNG.create(s.rngState), sites = [];
    for (var r = 0; r < gridRows(s); r++) {
      for (var c = 0; c < gridCols(s); c++) {
        if (matchable(s, r, c, cellAt(s, r, c))) sites.push({ r: r, c: c });
      }
    }
    var colors = sites.map(function (p) { return s.grid[p.r][p.c].c; });
    for (var tries = 0; tries < 32 && sites.length > 1 && !hasLegalAction(s); tries++) {
      rng.shuffle(colors);
      sites.forEach(function (p, i) { s.grid[p.r][p.c].c = colors[i]; });
    }
    if (!hasLegalAction(s) && sites.length) {
      var min = s.cfg.minGroup || 2;
      for (var i = 0; i < sites.length; i++) {
        var candidate = sites[i];
        var wanted = [candidate], visited = {};
        visited[key(candidate.r, candidate.c)] = true;
        for (var j = 0; j < wanted.length && wanted.length < min; j++) {
          neighbors(wanted[j].r, wanted[j].c).forEach(function (nb) {
            var id = key(nb[0], nb[1]);
            if (visited[id] || !matchable(s, nb[0], nb[1], cellAt(s, nb[0], nb[1]))) return;
            visited[id] = true;
            wanted.push({ r: nb[0], c: nb[1] });
          });
        }
        if (wanted.length < min) continue;
        var color = s.grid[candidate.r][candidate.c].c;
        wanted.slice(0, min).forEach(function (p) { s.grid[p.r][p.c].c = color; });
        break;
      }
      if (!hasLegalAction(s)) {
        // A split wall can leave only isolated cubes. Give one a way to
        // reopen the wall and retain every obstacle and marked drop.
        s.grid[sites[0].r][sites[0].c].s = S_ROCKET_H;
      }
    }
    s.rngState = rng.state;
  }

  // Fire one special; queue any specials caught in its blast (chains).
  function detonate(s, r, c, special, cleared, fired, onChain) {
    var blast = blastCells(s, r, c, special);
    s.events.push({ type: 'blast', special: special, r: r, c: c, cells: clone(blast) });
    for (var i = 0; i < blast.length; i++) {
      var br = blast[i].r, bc = blast[i].c, k = key(br, bc);
      if (br === r && bc === c) {
        // The special's own cell is part of the blast line: it counts as a
        // cleared cube (the special itself was already counted by the caller).
        if (!cleared[k]) {
          var self = cellAt(s, br, bc);
          cleared[k] = { r: br, c: bc, color: self ? self.c : 0 };
          countGoal(s, cleared[k].color);
          s.score.cubes++;
          s.score.popPoints += POP_PT;
        }
        continue;
      }
      var target = cellAt(s, br, bc);
      if (!target || cleared[k]) continue;
      if (target.s !== S_NONE) {
        if (!fired[k]) {
          fired[k] = true;
          onChain();
          detonate(s, br, bc, target.s, cleared, fired, onChain);
        }
      } else {
        cleared[k] = { r: br, c: bc, color: target.c };
        countGoal(s, target.c);
        s.score.cubes++;
        s.score.popPoints += POP_PT;
      }
    }
  }

  // Ensure at least one legal action exists: shuffle until true, with a
  // deterministic forced-pair fallback so the loop is provably bounded.
  function guaranteeMove(s) {
    if (hasLegalAction(s)) return;
    if (s.cfg.boardSetup) {
      rescueBoard(s);
      return;
    }
    var rng = RNG.create(s.rngState);
    var rows = gridRows(s), cols = gridCols(s);
    var attempts = 0;
    while (!hasLegalAction(s) && attempts < 32) {
      attempts++;
      var cells = [];
      var r, c;
      for (r = 0; r < rows; r++) for (c = 0; c < cols; c++) if (s.grid[r][c]) cells.push(s.grid[r][c]);
      rng.shuffle(cells);
      var i = 0;
      for (r = 0; r < rows; r++) for (c = 0; c < cols; c++) s.grid[r][c] = cells[i++] || null;
    }
    if (!hasLegalAction(s)) {
      // Force a pair in the bottom-left corner.
      var col = s.grid[rows - 1][0] ? s.grid[rows - 1][0].c : 0;
      s.grid[rows - 1][0] = { c: col, s: S_NONE };
      s.grid[rows - 1][1] = { c: col, s: S_NONE };
    }
    s.rngState = rng.state;
  }

  function finalizeScore(s) {
    var sc = s.score;
    sc.total = sc.popPoints + sc.groupBonus + sc.specialBonus + sc.chainBonus +
      sc.moveBonus + sc.timeBonus + sc.waveBonus + (sc.bombBonus || 0);
  }

  function currentScore(s) {
    var sc = s.score;
    return sc.popPoints + sc.groupBonus + sc.specialBonus + sc.chainBonus +
      sc.moveBonus + sc.timeBonus + sc.waveBonus + (sc.bombBonus || 0);
  }

  // ---------- hints (same legality surface as play) ----------

  function objectiveHint(state, acts) {
    var cfg = state.cfg;
    if (!cfg.objectives) return null;
    function needs(kind) {
      return cfg.objectives[kind] != null && state.objectives[kind] < cfg.objectives[kind];
    }
    function helps(a) {
      if (a.kind === 'pop' && needs('rocket')
          && a.size >= (cfg.rocketAt || 99) && a.size < (cfg.bombAt || 99)) return true;
      var sites = a.kind === 'pop' ? groupAt(state, a.r, a.c) : blastCells(state, a.r, a.c, a.special);
      return sites.some(function (p) {
        var obstacle = obstacleAt(state, p.r, p.c);
        if (a.kind === 'fire' && obstacle && obstacle.kind !== 'lock'
            && (needs(obstacle.kind) || obstacle.kind === 'spill' && cfg.objectives.spill != null)) return true;
        if (obstacle) return false;
        if (neighbors(p.r, p.c).some(function (n) {
          var near = obstacleAt(state, n[0], n[1]);
          return near && (needs(near.kind) || near.kind === 'spill' && cfg.objectives.spill != null);
        })) return true;
        if (needs('drop')) {
          for (var r = p.r - 1; r >= 0 && !obstacleAt(state, r, p.c); r--) {
            var cell = cellAt(state, r, p.c);
            if (cell && cell.drop) return true;
          }
        }
        return false;
      });
    }
    var best = acts.find(helps);
    return best ? { r: best.r, c: best.c, size: best.size, why: 'goal' } : null;
  }

  function hint(state) {
    var acts = legalActions(state);
    if (!acts.length) return null;
    var objective = objectiveHint(state, acts);
    if (objective) return objective;
    var cfg = state.cfg;
    var i, a;
    // 1) a group that creates a bomb.
    for (i = 0; i < acts.length; i++) {
      a = acts[i];
      if (a.kind === 'pop' && a.size >= (cfg.bombAt || 99))
        return { r: a.r, c: a.c, size: a.size, why: 'make-bomb' };
    }
    // 2) a group that creates a rocket.
    for (i = 0; i < acts.length; i++) {
      a = acts[i];
      if (a.kind === 'pop' && a.size >= (cfg.rocketAt || 99))
        return { r: a.r, c: a.c, size: a.size, why: 'make-rocket' };
    }
    // 3) a special whose blast hits another special (chain).
    for (i = 0; i < acts.length; i++) {
      a = acts[i];
      if (a.kind === 'fire') {
        var blast = blastCells(state, a.r, a.c, a.special);
        for (var b = 0; b < blast.length; b++) {
          var t = state.grid[blast[b].r][blast[b].c];
          if (t && t.s !== S_NONE && !(blast[b].r === a.r && blast[b].c === a.c))
            return { r: a.r, c: a.c, size: 1, why: 'chain' };
        }
      }
    }
    // 4) a group containing a goal color.
    var best = null;
    for (i = 0; i < acts.length; i++) {
      a = acts[i];
      if (a.kind === 'pop') {
        var color = state.grid[a.r][a.c].c;
        var needed = cfg.goals[color] != null && (state.goals[color] || 0) < cfg.goals[color];
        if (needed && (!best || a.size > best.size)) best = { r: a.r, c: a.c, size: a.size, why: 'goal' };
      }
    }
    if (best) return best;
    // 5) the biggest group available.
    best = null;
    for (i = 0; i < acts.length; i++)
      if (acts[i].kind === 'pop' && (!best || acts[i].size > best.size))
        best = { r: acts[i].r, c: acts[i].c, size: acts[i].size, why: 'biggest' };
    if (best) return best;
    // 6) fire any special.
    a = acts[0];
    return { r: a.r, c: a.c, size: 1, why: 'fire' };
  }

  // ---------- validation (network / replay boundary) ----------

  function validateCommandShape(cmd, maxLen) {
    if (!cmd || typeof cmd !== 'object') return INVALID.BAD_SHAPE;
    if (JSON.stringify(cmd).length > (maxLen || 512)) return INVALID.BAD_SHAPE;
    if (cmd.type !== 'pop' && cmd.type !== 'resign' && cmd.type !== 'tick') return INVALID.BAD_CMD;
    if (cmd.id != null && (typeof cmd.id !== 'string' || cmd.id.length > 64)) return INVALID.BAD_SHAPE;
    if (cmd.type === 'pop') {
      if (!Number.isInteger(cmd.r) || !Number.isInteger(cmd.c)) return INVALID.BAD_SHAPE;
      if (cmd.r < -1 || cmd.r > 99 || cmd.c < -1 || cmd.c > 99) return INVALID.BAD_SHAPE;
    }
    return null;
  }

  // ---------- serialization ----------

  function serialize(state) { return JSON.stringify(state); }
  function deserialize(json) {
    var s = JSON.parse(json);
    if (s.v !== STATE_VERSION) throw new Error('unsupported state version ' + s.v);
    return s;
  }

  return {
    STATE_VERSION: STATE_VERSION,
    TERMINAL: TERMINAL,
    INVALID: INVALID,
    S_NONE: S_NONE, S_ROCKET_H: S_ROCKET_H, S_ROCKET_V: S_ROCKET_V, S_BOMB: S_BOMB,
    createGame: createGame,
    applyCommand: applyCommand,
    checkPop: checkPop,
    groupAt: groupAt,
    legalActions: legalActions,
    blastCells: blastCells,
    goalsComplete: goalsComplete,
    hint: hint,
    hashState: hashState,
    stableStringify: stableStringify,
    currentScore: currentScore,
    serialize: serialize,
    deserialize: deserialize,
    clone: clone,
    validateCommandShape: validateCommandShape
  };
});
