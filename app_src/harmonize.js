// Size selection shared with TypeR Studio (web/harmonize.js). The adapter
// below supplies Photoshop's actual ink bounds instead of browser font metrics.
import { subpathsFromDescriptor } from "./oneClick/bubblePlan";
import { flatten, contains } from "./oneClick/geometry";

// What Harmonize Text Sizes goes by, measured on chapters set by hand (three series, 600 texts): at the
// size a typesetter gives a font, nine texts in ten stay 0.6 of that size clear of their
// bubble's wall, and a text is only set smaller when it would come within 0.3 of it.
//   tight   closer to the wall than this share of its size, a text doesn't fit
//   airy    this clear of the wall, a text has all the room it needs
//   roomy   the share of a font's texts that are airy at the size its bubbles call for
//   near    a size down to this share of the one the bubbles call for is kept: it was chosen
//           (by hand it is never under 0.81 of it, on a page or on a chapter)
//   page    on one page, the share of fitting texts under which the whole page goes down a step
//   floor   how small a text may get in a small bubble, as a share of the font's size
//   few     with fewer texts than this, a font's bubbles don't tell what size they call for
//   stride  from a size to the next one down, as a share of the size
//   spread  a font's size is never under this share of the one half of its bubbles call for
//           (by hand, nine bubbles in ten hold 0.76 to 0.87 of what half of them hold: under 0.7, the
//           small ones are too many to set the size of the others)
//   air     how much room is asked, 1 being what was measured: under it the bubbles are fuller
//           (tight and airy are that share of themselves), over it the texts have more air
//   room    the same, asked as sizes: so many steps under what the bubbles call for (airier),
//           or over it when under zero (fuller). The share it comes to is found (see airFor).
//   refit   the sizes the texts have are not kept for being near what the bubbles call for:
//           each font goes to that size (the room asked for has just been chosen)
//   fitted  the sizes found that way for these pages' fonts ({ group: size }): the other
//           pages of the chapter take them too, where they suit
const RULES = { tight: 0.3, airy: 0.6, roomy: 0.9, near: 0.78, page: 0.6, floor: 0.7, few: 9, stride: 0.055, spread: 0.7, air: 1, refit: false };
// The rules a run goes by: the usual ones, these over them, and the room asked for counted in
const rulesOf = (rules) => {
  const r = Object.assign({}, RULES, rules);
  if (r.air > 0 && r.air !== 1) {
    r.tight *= r.air;
    r.airy *= r.air;
  }
  r.air = 1;
  return r;
};
// The share of a font's texts its size must fit, the others being the small bubbles. One
// page tells less than a chapter: a page of hand-set texts has up to two in ten that don't
// fit at the size of the others, a chapter one in ten.
const mostOf = (count) => 0.9 - 0.45 / Math.sqrt(count);
// The same of the share that must be airy: a few pages with one panel of small bubbles
// would bring the size of a whole chapter down
const roomyOf = (count, rules) => rules.roomy - (count < 60 ? ((0.3 / Math.sqrt(count)) * (60 - count)) / 60 : 0);

const share = (list, size, clear) => (list.length ? list.filter((item) => item.fit(size) >= clear).length / list.length : 1);
// A font's texts, before a size is found for them: the size most of them have, the step from
// a size to the next, and its ordinary texts (`body`). Null for a font set by eye.
const prepare = (list, group, r) => {
  // The size most of them have: the font's own, as its style set it
  const counts = new Map();
  list.forEach((item) => counts.set(item.size, (counts.get(item.size) || 0) + 1));
  let usual = list[0].size;
  counts.forEach((count, size) => {
    if (count > counts.get(usual) || (count === counts.get(usual) && size > usual)) usual = size;
  });
  // From a size to the next one down: about a twentieth of the size, in whole steps of
  // what is typed. 16, 15, 14 px; 40, 38, 36 px; 7.5, 7, 6.5 pt on a 168 ppi page.
  const grain = list[0].step || 1;
  const asked = r.base && r.base[group] > 0 ? r.base[group] : 0;
  let steady = list.length >= 3 && counts.get(usual) >= list.length * 0.4;
  // Sizes in disorder around one size (15, 16, 17 for a font that should have had one, on a
  // page lettered by several hands, or a size at a time): one font's ordinary text all the
  // same, around the size in their middle. Three in four within a sixth of it, or they are
  // not in disorder: they were set one by one. And six texts at least: three shouts of
  // three sizes were each given theirs.
  let over = 1.1;
  if (!steady && list.length >= 6) {
    const sorted = list.map((item) => item.size).sort((a, b) => a - b);
    const middle = sorted[Math.floor(sorted.length / 2)];
    if (sorted.filter((size) => size >= middle * 0.85 && size <= middle * 1.18).length >= sorted.length * 0.75) {
      usual = Math.round(middle / grain) * grain;
      steady = true;
      over = 1.18;
    }
  }
  const step = Math.max(grain, Math.round((usual * r.stride) / grain) * grain);
  // A font set at every size (shouts, thoughts, titles), or two texts: set by eye, and left so
  if (!steady && !asked) return null;
  // What was set larger on purpose, or much smaller in a bubble with room to spare (a
  // whisper), isn't the font's ordinary text: left as it is too
  const apart = (item) => item.size > usual * over || (item.size <= usual * 0.8 && item.fit(item.size) >= r.airy * 2);
  return { group, usual, grain, asked, step, body: asked ? list : list.filter((item) => !apart(item)) };
};
// The size a font's bubbles call for: the largest that leaves most of them airy.
// What goes in its bubble at no size isn't in a bubble: it says nothing of them (`placed`:
// the others). And a font whose bubbles are of every size (thoughts, asides) isn't brought
// down to its smallest ones: not under `spread` of what half of them call for.
const calledFor = (font, r) => {
  const { usual, grain } = font;
  const least = Math.max(grain, Math.round((usual * 0.4) / grain) * grain);
  const placed = font.body.filter((item) => item.fit(least) >= r.tight);
  const nMax = Math.floor((usual * 3) / grain);
  if (!placed.length || nMax < 1) return { placed, called: 0 };
  const roomy = roomyOf(placed.length, r);
  const cache = new Map();
  const airyAt = (idx) => {
    let value = cache.get(idx);
    if (value === undefined) {
      value = share(placed, idx * grain, r.airy);
      cache.set(idx, value);
    }
    return value;
  };
  // Binary search for the largest step meeting a threshold (airyAt is monotone non-increasing,
  // except for a possible single-step bump at `usual` where real measured clearance applies)
  const largestAt = (lo, hi, target) => {
    if (lo > hi || airyAt(lo) < target) return 0;
    let low = lo;
    let high = hi;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (airyAt(mid) >= target) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  const usualIdx = Math.round(usual / grain);
  const bump = (idx, hi, target) => (usualIdx > idx && usualIdx <= hi && airyAt(usualIdx) >= target ? usualIdx : idx);
  let halfIdx = bump(largestAt(1, nMax, 0.5), nMax, 0.5);
  let calledIdx;
  if (roomy <= 0.5) {
    calledIdx = bump(largestAt(1, nMax, roomy), nMax, roomy);
  } else if (!halfIdx) {
    calledIdx = 0;
  } else {
    const floorIdx = Math.max(1, Math.floor((halfIdx * grain * r.spread) / grain));
    const direct = bump(largestAt(floorIdx, halfIdx, roomy), halfIdx, roomy);
    calledIdx = Math.max(direct, floorIdx);
  }
  return { placed, called: calledIdx * grain };
};
// The room asked for as sizes (`rules.room`): that many steps under what the bubbles call
// for (airier), or over it (fuller, under zero). What share of the usual room makes the
// bubbles of the font with the most texts call for that size is what the rules then go by,
// for every font: a text is tight, or airy, by that share of what it usually takes.
// Without a font with texts enough to tell, about a quarter more or less of it a step.
const ROOMS = { "-2": 0.58, "-1": 0.76, 1: 1.3, 2: 1.7 };
const airFor = (groups, rules, room) => {
  const r = rulesOf(Object.assign({}, rules, { air: 1 }));
  let main = null;
  groups.forEach((list, group) => {
    const font = prepare(list, group, r);
    if (font && !font.asked && font.body.length >= r.few && (!main || font.body.length > main.body.length)) main = font;
  });
  const roughly = ROOMS[room] || 1;
  if (!main) return roughly;
  const { placed, called } = calledFor(main, r);
  const target = called - room * main.step;
  if (!called || !placed.length || target < main.grain) return roughly;
  // How clear of the wall the texts must be asked to be for a size to be the one called for:
  // as much as the least airy of the share of them that must be airy is, at that size
  const need = Math.max(1, Math.ceil(roomyOf(placed.length, r) * placed.length - 1e-9));
  const least = (size) => placed.map((item) => item.fit(size)).sort((a, b) => b - a)[need - 1];
  const here = least(target);
  const above = least(target + main.grain);
  if (!(here > 0)) return roughly;
  // Between what would call for the size above and what this one bears
  const airy = above > 0 && above < here ? Math.sqrt(above * here) : here * 0.97;
  return Math.max(0.3, Math.min(3, airy / r.airy));
};

// The sizes of a set of texts. Each item: { id, page, group, bubble, size, step, fit(size) }
//   size   the size it has, in the unit sizes are typed in; step, that unit's step
//   fit    how clear of the wall it can be at a size, as a share of that size (-1: it doesn't go in)
//   bubble what tells its bubble from the others, or null
// `rules.base`: a size per group ({ group: size }) rather than the one found; `rules.prior`:
// the sizes found before, for the same fonts on other pages.
// Answers { sizes: Map id -> { size, tight }, bases: Map group -> { size, usual, count } },
// and `air`, the share of the usual room it went by.
// A text with no entry keeps its size: a font set at every size, a text made larger or much
// smaller on purpose, one that goes in its bubble at no size.
const sizesFor = (items, rules) => {
  const sizes = new Map();
  // The ordinary texts of a font that go in their bubble at no size it could give them
  const misfits = new Set();
  const bases = new Map();
  const groups = new Map();
  items.forEach((item) => {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  });
  const given = rules && rules.air > 0 ? rules.air : 0;
  const air = given || (rules && rules.room ? airFor(groups, rules, rules.room) : 1);
  const r = rulesOf(Object.assign({}, rules, { air }));
  // The largest size from `from` down that fits. Each step down costs some of the text's
  // reading: the smaller it gets, the closer to the wall it is let to be, down to half of
  // what is asked at the font's size. Null when it goes in its bubble at none of them:
  // what was found around it isn't a bubble that holds it, and it is left as it is.
  const down = (item, from, step) => {
    const steps = Math.max(1, Math.floor((from * (1 - r.floor)) / step + 1e-6));
    let last = null;
    for (let i = 0; i <= steps; i++) {
      const size = from - i * step;
      if (size < step) break;
      const clear = item.fit(size);
      if (clear >= r.tight * Math.max(0.5, 1 - 0.17 * i)) return { size, tight: clear < r.tight };
      if (clear >= 0) last = size;
    }
    return last ? { size: last, tight: true } : null;
  };
  // The fonts with many texts first: the few texts of another font follow what they found
  let followed = 1;
  let followedCount = 0;
  const ordered = Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length);
  ordered.forEach(([group, list]) => {
    const font = prepare(list, group, r);
    if (!font) return;
    const { usual, grain, asked, step, body } = font;
    let base = asked || usual;
    if (!asked && body.length >= r.few) {
      // The size the texts have is kept when it is near the one their bubbles call for, or
      // over it and still fitting most of them: it was chosen. One far from it was not
      // chosen for these pages.
      const { placed, called } = calledFor(font, r);
      const chosen = (size) => (!called || size >= called * r.near) && share(placed, size, r.tight) >= mostOf(placed.length);
      // Far from it: the size found for this font on the pages done before, when it suits
      // these too (a chapter done a page at a time comes out at one size), or the one called for
      const before = r.prior && r.prior[group];
      const fitted = r.fitted && r.fitted[group];
      if (placed.length && r.refit) base = called || usual;
      else if (placed.length && fitted && chosen(fitted)) base = fitted;
      else if (placed.length && !chosen(usual)) base = before && chosen(before) ? before : called || usual;
      if (body.length > followedCount) {
        followedCount = body.length;
        followed = base / usual;
      }
    } else if (!asked) {
      // Too few texts to tell what their bubbles call for: the size they have, moved as the
      // font with the most texts was, and down while half of them don't fit
      const before = !r.refit && ((r.fitted && r.fitted[group]) || (r.prior && r.prior[group]));
      if (followed !== 1) base = before || Math.max(grain, Math.round((usual * followed) / grain) * grain);
      let lower = base;
      while (lower - step >= base * r.floor && share(body, lower, r.tight) < 0.5) lower -= step;
      if (share(body, lower, r.tight) >= 0.5) base = lower;
    }
    bases.set(group, { size: base, usual, count: body.length });
    const pages = new Map();
    body.forEach((item) => {
      if (!pages.has(item.page)) pages.set(item.page, []);
      pages.get(item.page).push(item);
    });
    pages.forEach((texts) => {
      // A page of small bubbles: all of it a step down, rather than half of it, when a step
      // or two is all it takes for most of them to fit
      let own = base;
      if (texts.length >= 3 && share(texts, base, r.tight) < r.page) {
        const lower = [base - step, base - 2 * step].find((size) => size >= step && share(texts, size, r.tight) >= r.page);
        if (lower) own = lower;
      }
      texts.forEach((item) => {
        const found = down(item, own, step);
        if (found) sizes.set(item.id, found);
        else misfits.add(item.id);
      });
      // The texts of the page that don't fit at its size share one smaller size, rather than
      // each its own: the one that suits the most of them. A size suits a text that fits at
      // it, or nearly; one under what the text could have suits it less, step after step. A
      // bubble far smaller than the others keeps its own size.
      const small = texts.filter((item) => sizes.has(item.id) && sizes.get(item.id).size < own);
      if (small.length < 2) return;
      const need = new Map(small.map((item) => [item.id, sizes.get(item.id).size]));
      const nearly = new Map(small.map((item) => {
        let size = need.get(item.id);
        while (size + step < own && item.fit(size + step) >= r.tight / 2) size += step;
        return [item.id, size];
      }));
      let shared = 0;
      let suited = 0;
      for (let size = own - step; size >= Math.min(...need.values()); size -= step) {
        let score = 0;
        small.forEach((item) => {
          const wanted = need.get(item.id);
          if (wanted <= size && size <= nearly.get(item.id)) score += 1;
          else if (wanted > size) score += Math.max(0, 1 - (0.34 * (wanted - size)) / step);
        });
        if (score > suited + 1e-9) {
          suited = score;
          shared = size;
        }
      }
      small.forEach((item) => {
        const wanted = need.get(item.id);
        if (wanted === shared || nearly.get(item.id) < shared || wanted - shared > 2 * step) return;
        sizes.set(item.id, { size: shared, tight: sizes.get(item.id).tight || shared > wanted });
      });
    });
  });
  // The texts of one bubble (its two halves, its lobes) speak with one voice
  const together = new Map();
  items.forEach((item) => {
    if (item.bubble === null || item.bubble === undefined || !sizes.has(item.id)) return;
    const key = item.group + "|" + item.bubble;
    if (!together.has(key)) together.set(key, []);
    together.get(key).push(item);
  });
  together.forEach((list) => {
    if (list.length < 2) return;
    const least = Math.min(...list.map((item) => sizes.get(item.id).size));
    list.forEach((item) => { sizes.get(item.id).size = least; });
  });
  return { sizes, bases, air, misfits };
};

// Preserve manual line breaks and the centre of each layer. The nearest
// point of the contour to the scaled ink rectangle limits growth.
const clearance = (item) => {
  const box = item.box;
  let outline;
  try {
    outline = subpathsFromDescriptor(item.path, item.resolution)
      .map((sub) => flatten(sub.contour))
      .find((poly) => contains(poly, { x: box.xMid, y: box.yMid }));
  } catch (error) { return null; }
  if (!outline) return null;
  const points = [];
  outline.forEach((start, i) => {
    const end = outline[(i + 1) % outline.length];
    const dx = end[0] - start[0], dy = end[1] - start[1];
    const n = Math.min(256, Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 3)));
    for (let k = 0; k < n; k++) points.push([Math.abs(start[0] + dx * k / n - box.xMid), Math.abs(start[1] + dy * k / n - box.yMid)]);
  });
  return (size) => {
    const halfWidth = box.width * size / (2 * item.pixels);
    const halfHeight = box.height * size / (2 * item.pixels);
    let gap = Infinity;
    for (const [x, y] of points) {
      gap = Math.min(gap, Math.max(x - halfWidth, y - halfHeight));
      if (gap < 0) return -1;
    }
    return gap / size;
  };
};

export const harmonizePlan = (pages, selection) => {
  const items = [];
  const counts = new Map();
  pages.forEach(({ items: layers }, page) => layers.forEach((layer) => {
    if (!layer.room) return;
    const fit = clearance(layer);
    if (!fit) return;
    const group = JSON.stringify([layer.font, layer.width, layer.resolution]);
    const size = Math.round(layer.pixels * 100) / 100;
    const bubble = [page, layer.room.left, layer.room.top, layer.room.right, layer.room.bottom].join("/");
    items.push({ page, group, id: items.length, size, bubble, fit, layer, step: size < 12 ? 0.5 : 1 });
    if (!counts.has(group)) counts.set(group, []);
    counts.get(group).push(size);
  }));
  // A short selection may be the only dialogue on the page. Where there
  // is no dominant size use the middle one, never an isolated title.
  const base = {};
  counts.forEach((list, group) => {
    if (list.length < 2 || list.length > 5) return;
    list.sort((a, b) => a - b);
    if (list[list.length - 1] <= list[0] * 1.35) base[group] = list[Math.floor((list.length - 1) / 2)];
  });
  const { sizes } = sizesFor(items, { base });
  const changes = pages.map(() => []);
  for (const { id, page, layer } of items) {
    if (selection && !layer.selected) continue;
    const target = sizes.get(id)?.size;
    if (!target || Math.abs(target - layer.pixels) < 0.05) continue;
    changes[page].push({ id: layer.id, text: layer.text, pixels: layer.pixels, font: layer.font, target });
  }
  return changes;
};
