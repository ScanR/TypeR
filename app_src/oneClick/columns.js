// Layout search for a vertical text set from the top, as Chinese and Japanese
// pages set it: columns of the same length, all starting at the same height,
// only the last one shorter. The solver's own search (solver.js) fits centred
// lines to the bubble's silhouette, which such a text does not follow.
//
// It works a quarter turn back, like the rest of a vertical layout (see
// turnedPlan in layout.js): a column is a line that runs from left to right,
// the lines follow each other downwards, and every line starts at the axis
// (its metric runs from about 0 to its length). Same model, options and
// candidates as the solver, so that the layout verifies and composes either.
// Plain ES5: it runs in the Legacy panel and in the UXP host.

/* eslint-disable no-var */
import { solverInternals } from "./solver";

// A column that ends on one of these ends where the sentence pauses
var PAUSE = /[、。，．！？；：…‥—」』）】》〉”’,.!?;:]$/;

// Where the words of a text start, when the host can tell (a recent browser:
// not the oldest Legacy panels): { index: true }, or null
export function wordStarts(source) {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") return null;
  try {
    var starts = {},
      // Kana in it: Japanese
      segments = new Intl.Segmenter(/[\u3041-\u30ff]/.test(source) ? "ja" : "zh", { granularity: "word" }).segment(source),
      iterator = segments[Symbol.iterator]();
    for (var step = iterator.next(); !step.done; step = iterator.next()) starts[step.value.index] = true;
    return starts;
  } catch (error) {
    return null;
  }
}

// What the search needs to know of a line beside its metric: whether it ends
// on a pause, and whether the break after it cuts a word (starts: wordStarts
// of the text, end: where the line ends in it)
export function columnTraits(text, starts, end) {
  return { pause: PAUSE.test(text), split: !!starts && starts[end] !== true };
}

function rank(candidate) {
  return candidate.size - candidate.penalty;
}

function widthOf(edge) {
  return edge.metric.right - edge.metric.left;
}

// How far the columns are from one block: the ones before the last should be
// as long as the longest, and a last column of one character is a widow
function raggedness(lines) {
  var n = lines.length,
    peak = 0,
    loss = 0,
    i;
  for (i = 0; i < n; i++) peak = Math.max(peak, widthOf(lines[i].edge));
  if (!(peak > 0)) return 0;
  for (i = 0; i < n - 1; i++) {
    var short = (peak - widthOf(lines[i].edge)) / peak;
    loss += short * short;
  }
  return loss;
}

// A last column much shorter than the others reads as a leftover: how far
// under two fifths of the longest it is, squared (0 for a single column)
function leftover(width, peak, alone) {
  if (alone || !(peak > 0)) return 0;
  var missing = Math.max(0, 0.4 - width / peak) / 0.4;
  return missing * missing;
}

// What a break costs beside the room it leaves: a column that ends where the
// sentence pauses is welcome, one that cuts a word in two is not
var PAUSE_GAIN = 0.03,
  SPLIT_COST = 0.05;

// The penalty of placed columns: how far from a block, how the block sits in
// the bubble (the solver's own comfort and proportions), a hyphen added
function score(candidate, selection, opts, poly) {
  var lines = candidate.lines,
    peak = 0,
    breaks = 0,
    i;
  for (i = 0; i < lines.length; i++) peak = Math.max(peak, widthOf(lines[i].edge));
  var block = solverInternals.block(candidate.top, candidate.bottom, peak, candidate.size, selection, opts, lines, candidate.axis, poly);
  for (i = 0; i < lines.length - 1; i++) breaks += (lines[i].edge.split ? SPLIT_COST : 0) - (lines[i].edge.pause ? PAUSE_GAIN : 0);
  var last = lines[lines.length - 1].edge;
  candidate.blockMatched = block.matched;
  candidate.comfortPenalty = block.comfort;
  candidate.penalty =
    60 * (raggedness(lines) + breaks) +
    8 * leftover(widthOf(last), peak, lines.length === 1) +
    Math.min(18, 300 * Math.max(0, block.loss - 0.02)) +
    block.comfort +
    // A single column is no block to hold against the bubble's proportions
    (block.matched || lines.length === 1 ? 0 : 1000) +
    (candidate.variant.insertion ? 6 : 0);
  return candidate;
}

// The columns placed with the middle of their ink on the bubble's centre, or
// null when one of them leaves the polygon
function place(lines, size, selection, poly, pad) {
  var ink = solverInternals.inkBox(lines, size, 0),
    axis = selection.xMid - (ink.left + ink.right) / 2,
    dy = selection.yMid - (ink.top + ink.bottom) / 2,
    moved = [];
  for (var i = 0; i < lines.length; i++) {
    var baseline = lines[i].baseline + dy;
    if (!solverInternals.fitsExactBand(poly, lines[i].edge.metric, size, baseline, axis, pad)) return null;
    moved.push({ edge: lines[i].edge, baseline: baseline, safe: null });
  }
  return { lines: moved, axis: axis, top: ink.top + dy, bottom: ink.bottom + dy };
}

function boxOf(poly) {
  var l = Infinity,
    t = Infinity,
    r = -Infinity,
    b = -Infinity;
  for (var i = 0; i < poly.length; i++) {
    l = Math.min(l, poly[i][0]);
    t = Math.min(t, poly[i][1]);
    r = Math.max(r, poly[i][0]);
    b = Math.max(b, poly[i][1]);
  }
  return { width: r - l, height: b - t };
}

// The best columns of one variant at the size asked (opts.max), or null.
// For every length a column may have at most and every number of columns:
// the breaks that leave the columns the fullest, then where they sit.
function search(variant, poly, selection, opts) {
  var size = opts.max,
    edges = variant.edges,
    nodes = variant.nodes,
    end = nodes - 1,
    room = boxOf(poly),
    along = (opts.wordRoom || room.width - 2 * opts.pad) / size,
    across = room.height - 2 * opts.pad,
    leading = opts.leading || 1.2,
    maxRows = Math.max(1, Math.min(16, nodes - 1, Math.floor(across / (size * leading)) + 1)),
    byNode = [],
    best = null,
    seen = {},
    i;
  if (!(size > 0) || size < opts.min - 0.001) return null;
  for (i = 0; i < nodes; i++) byNode.push([]);
  // The lengths a column may have at most: the widths of the lines, the
  // longest of each twentieth of the size
  var caps = [],
    capAt = {};
  for (i = 0; i < edges.length; i++) {
    var edge = edges[i],
      w = widthOf(edge);
    // No lone punctuation column under the words (flags, see solverModel)
    if (edge.flags & 4) continue;
    if (w > along) continue;
    byNode[edge.from].push(edge);
    var capKey = Math.round(w * 20);
    if (capAt[capKey] === undefined) {
      capAt[capKey] = caps.length;
      caps.push(w);
    } else if (w > caps[capAt[capKey]]) caps[capAt[capKey]] = w;
  }
  caps.sort(function (a, b) {
    return a - b;
  });
  for (var ci = 0; ci < caps.length; ci++) {
    if (opts.deadline && new Date().getTime() > opts.deadline) {
      opts.exhausted = true;
      break;
    }
    var cap = caps[ci] + 0.000001,
      reached = caps[ci] - 0.05;
    // cost[r][node * 2 + full]: the least raggedness of r columns that reach
    // node, each no longer than cap, with (full 1) or without one as long as
    // the cap. Only layouts with one are kept: the others belong to a shorter
    // cap. The two are told apart all along, or a cheaper layout without a
    // full column would hide the one with it.
    var cost = [[]],
      from = [[]];
    for (i = 0; i < nodes * 2; i++) cost[0][i] = Infinity;
    cost[0][0] = 0;
    for (var r = 1; r <= maxRows; r++) {
      cost[r] = [];
      from[r] = [];
      for (i = 0; i < nodes * 2; i++) cost[r][i] = Infinity;
      var any = false;
      for (var node = 0; node < end; node++) {
        var choices = byNode[node];
        for (var had = 0; had < 2; had++) {
          var before = cost[r - 1][node * 2 + had];
          if (before === Infinity) continue;
          for (var j = 0; j < choices.length; j++) {
            var e = choices[j],
              ew = widthOf(e);
            if (ew > cap) continue;
            var last = e.to === end,
              short = last ? 0 : (cap - ew) / cap,
              total = before + short * short + (last ? leftover(ew, cap, r === 1) * 0.1 : (e.split ? SPLIT_COST : 0) - (e.pause ? PAUSE_GAIN : 0)),
              slot = e.to * 2 + (had || ew >= reached ? 1 : 0);
            if (total < cost[r][slot]) {
              cost[r][slot] = total;
              from[r][slot] = { edge: e, had: had };
              any = true;
            }
          }
        }
      }
      if (!any) break;
      if (cost[r][end * 2 + 1] === Infinity) continue;
      var chosen = [],
        at = end * 2 + 1,
        signature = "";
      for (var back = r; back >= 1; back--) {
        var step = from[back][at];
        chosen.unshift(step.edge);
        at = step.edge.from * 2 + step.had;
      }
      for (i = 0; i < chosen.length; i++) signature += chosen[i].from + ">" + chosen[i].to + ",";
      if (seen[signature]) continue;
      seen[signature] = true;
      var lines = [],
        baseline = 0;
      for (i = 0; i < chosen.length; i++) {
        lines.push({ edge: chosen[i], baseline: baseline });
        baseline += chosen[i].leading * size;
      }
      var placed = place(lines, size, selection, poly, opts.pad);
      if (!placed) continue;
      var candidate = score({ size: size, axis: placed.axis, lines: placed.lines, top: placed.top, bottom: placed.bottom, penalty: 0, variant: variant }, selection, opts, poly);
      if (!best || rank(candidate) > rank(best)) best = candidate;
    }
  }
  return best;
}

function rescore(candidate, selection, opts, poly) {
  return score(candidate, selection, opts, poly);
}

// The same answer as the solver's solve(): the whole-word layout and the ones
// with a hyphen added, best first
function solve(batch) {
  var began = Date.now(),
    plans = [];
  for (var n = 0; n < batch.models.length; n++) {
    var model = batch.models[n],
      opts = Object.assign({}, model.opts);
    opts.deadline = Date.now() + 2500;
    var plain = search(model.variants[0], model.poly, model.selection, opts),
      plainExhausted = !!opts.exhausted,
      alternatives = [];
    for (var i = 1; i < model.variants.length; i++) {
      opts.deadline = Date.now() + 750;
      var other = search(model.variants[i], model.poly, model.selection, opts);
      if (other) alternatives.push(other);
    }
    alternatives.sort(function (a, b) {
      return rank(b) - rank(a);
    });
    var pack = (function (variants) {
      return function (candidate) {
        if (!candidate) return null;
        return {
          variant: variants.indexOf(candidate.variant),
          size: candidate.size,
          axis: candidate.axis,
          penalty: candidate.penalty,
          lines: candidate.lines.map(function (line) {
            return { edge: candidate.variant.edges.indexOf(line.edge), baseline: line.baseline, safe: null };
          }),
        };
      };
    })(model.variants);
    plans.push({ plain: pack(plain), plainExhausted: plainExhausted, alternatives: alternatives.slice(0, 4).map(pack) });
  }
  return { id: batch.id, plans: plans, searchMs: Date.now() - began };
}

export const columnsInternals = { search: search, rank: rank, rescore: rescore, solve: solve };
