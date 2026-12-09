/**
 * Rounded corners for SVG shapes (window.RoundCorners; pure, no DOM).
 *
 * Mermaid draws many shapes as <polygon>s or as paths of straight segments (diamonds, hexagons,
 * parallelograms, triangles, class boxes…), which CSS `rx` can't round. These functions rebuild
 * such outlines with every sharp corner replaced by a short curve: both segments meeting at the
 * corner are trimmed (so the curve's radius is about `radius`, whatever the angle) and joined by a quadratic curve through the old vertex.
 *
 * - `roundPolygon(points, radius)`: a <polygon>'s `points` attribute → path data.
 * - `roundPath(d, radius, { filled })`: path data → rounded path data, or null when there's nothing to round
 *   or the path uses commands we don't handle (arcs, quadratics…: left alone).
 *
 * Paths drawn the way mermaid's rough.js renderer does ("M a C … b M a C … b M b C … c", each
 * edge its own subpath, often twice) are first deduplicated and chained back into outlines, so
 * their corners can be found. Curved stretches (a stadium's ends, a document's wavy bottom) are
 * kept; only joins that turn by more than MIN_TURN are rounded, and near-reversals (a polygon
 * doubling back on itself) are left as they are.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RoundCorners = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const EPS = 0.01; // same point
  const JOIN_EPS = 0.5; // subpath end meets the next one's start
  const MIN_TURN = (12 * Math.PI) / 180;
  const MAX_TURN = (172 * Math.PI) / 180;
  const MAX_SHARE = 0.45; // a corner takes at most this much of a segment's length

  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const same = (a, b, eps = EPS) => dist(a, b) <= eps;
  const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const fmt = (n) => String(Math.round(n * 1000) / 1000);
  const pt = (p) => `${fmt(p.x)} ${fmt(p.y)}`;

  /** Parses path data into subpaths of { type: 'L' | 'C', p0, c1?, c2?, p1 }; null if unsupported. */
  function parsePath(d) {
    const tokens = String(d).match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
    if (!tokens) return null;
    const subpaths = [];
    let current = null;
    let pos = { x: 0, y: 0 };
    let start = pos;
    let cmd = null;
    let i = 0;
    const num = () => {
      const n = Number(tokens[i++]);
      if (!Number.isFinite(n)) throw new Error('bad number');
      return n;
    };
    try {
      while (i < tokens.length) {
        if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
        else if (!cmd) return null;
        const rel = cmd === cmd.toLowerCase();
        const off = rel ? pos : { x: 0, y: 0 };
        const point = () => { const x = num(); const y = num(); return { x: x + off.x, y: y + off.y }; };
        switch (cmd.toUpperCase()) {
          case 'M':
            pos = point();
            start = pos;
            current = { segs: [], closed: false, start: pos };
            subpaths.push(current);
            cmd = rel ? 'l' : 'L'; // further pairs are line-tos
            break;
          case 'L': {
            const p1 = point();
            current.segs.push({ type: 'L', p0: pos, p1 });
            pos = p1;
            break;
          }
          case 'H': {
            const p1 = { x: num() + (rel ? pos.x : 0), y: pos.y };
            current.segs.push({ type: 'L', p0: pos, p1 });
            pos = p1;
            break;
          }
          case 'V': {
            const p1 = { x: pos.x, y: num() + (rel ? pos.y : 0) };
            current.segs.push({ type: 'L', p0: pos, p1 });
            pos = p1;
            break;
          }
          case 'C': {
            const c1 = point(); const c2 = point(); const p1 = point();
            current.segs.push({ type: 'C', p0: pos, c1, c2, p1 });
            pos = p1;
            break;
          }
          case 'Z':
            if (!current) return null;
            if (!same(pos, start)) current.segs.push({ type: 'L', p0: pos, p1: start });
            current.closed = true;
            pos = start;
            cmd = null;
            // A command after Z without M starts a new subpath at the same point.
            if (i < tokens.length && !/^[mM]$/.test(tokens[i])) {
              current = { segs: [], closed: false, start };
              subpaths.push(current);
            }
            break;
          default:
            return null; // arcs, quadratics, smooth curves: not ours to touch
        }
        if (!current) return null;
      }
    } catch {
      return null;
    }
    return subpaths.filter((s) => s.segs.length);
  }

  /** A cubic whose control points lie on its chord is a line (rough.js draws lines that way). */
  function straighten(seg) {
    if (seg.type !== 'C') return seg;
    const len = dist(seg.p0, seg.p1);
    if (len < EPS) return seg;
    const off = (c) => {
      const v = sub(seg.p1, seg.p0); const w = sub(c, seg.p0);
      const along = (v.x * w.x + v.y * w.y) / (len * len);
      return Math.abs(v.x * w.y - v.y * w.x) / len <= 0.05 && along >= -0.01 && along <= 1.01;
    };
    return off(seg.c1) && off(seg.c2) ? { type: 'L', p0: seg.p0, p1: seg.p1 } : seg;
  }

  const cubicAt = (s, t) => {
    const a = lerp(s.p0, s.c1, t); const b = lerp(s.c1, s.c2, t); const c = lerp(s.c2, s.p1, t);
    const ab = lerp(a, b, t); const bc = lerp(b, c, t);
    return { a, b, c, ab, bc, p: lerp(ab, bc, t) };
  };

  /** Segment length (a cubic's by sampling). */
  function length(seg) {
    if (seg.type === 'L') return dist(seg.p0, seg.p1);
    let total = 0; let prev = seg.p0;
    for (let k = 1; k <= 16; k++) { const p = cubicAt(seg, k / 16).p; total += dist(prev, p); prev = p; }
    return total;
  }

  /** Direction leaving the start / arriving at the end. */
  function startDir(seg) {
    const cands = seg.type === 'C' ? [seg.c1, seg.c2, seg.p1] : [seg.p1];
    const q = cands.find((c) => !same(c, seg.p0)) || seg.p1;
    return sub(q, seg.p0);
  }
  function endDir(seg) {
    const cands = seg.type === 'C' ? [seg.c2, seg.c1, seg.p0] : [seg.p0];
    const q = cands.find((c) => !same(c, seg.p1)) || seg.p0;
    return sub(seg.p1, q);
  }

  function turn(a, b) {
    const la = Math.hypot(a.x, a.y); const lb = Math.hypot(b.x, b.y);
    if (la < EPS || lb < EPS) return 0;
    const cos = Math.max(-1, Math.min(1, (a.x * b.x + a.y * b.y) / (la * lb)));
    return Math.acos(cos);
  }

  /** t where the curve is `r` away from its start (fromEnd: from its end). */
  function tAtDistance(seg, r, fromEnd) {
    const anchor = fromEnd ? seg.p1 : seg.p0;
    let lo = 0; let hi = 1;
    for (let k = 0; k < 30; k++) {
      const mid = (lo + hi) / 2;
      const t = fromEnd ? 1 - mid : mid;
      if (dist(cubicAt(seg, t).p, anchor) < r) lo = mid; else hi = mid;
    }
    const m = (lo + hi) / 2;
    return fromEnd ? 1 - m : m;
  }

  /** The segment with `r` cut off its start (atStart) or its end. */
  function trim(seg, r, atStart) {
    if (r <= 0) return seg;
    if (seg.type === 'L') {
      const len = dist(seg.p0, seg.p1);
      const t = Math.min(r / len, 1);
      return atStart ? { ...seg, p0: lerp(seg.p0, seg.p1, t) } : { ...seg, p1: lerp(seg.p1, seg.p0, t) };
    }
    const t = tAtDistance(seg, r, !atStart);
    const s = cubicAt(seg, t);
    return atStart
      ? { type: 'C', p0: s.p, c1: s.bc, c2: s.c, p1: seg.p1 }
      : { type: 'C', p0: seg.p0, c1: s.a, c2: s.ab, p1: s.p };
  }

  /** Path data for one outline (segments in order) with its corners rounded. */
  function roundOutline(segs, closed, radius) {
    const n = segs.length;
    const lens = segs.map(length);
    // Corner k sits at the end of segment k (closed: the last one wraps to segment 0).
    const cut = new Array(n).fill(0);
    for (let k = 0; k < n; k++) {
      const next = k + 1 < n ? k + 1 : closed ? 0 : -1;
      if (next < 0 || next === k) continue;
      const angle = turn(endDir(segs[k]), startDir(segs[next]));
      if (angle < MIN_TURN || angle > MAX_TURN) continue;
      // Trim so the curve reads as the same radius at sharp and blunt corners alike.
      const want = radius / Math.tan((Math.PI - angle) / 2);
      cut[k] = Math.min(want, lens[k] * MAX_SHARE, lens[next] * MAX_SHARE);
    }
    if (!cut.some((c) => c > 0)) return null;
    const before = (k) => (k > 0 ? cut[k - 1] : closed ? cut[n - 1] : 0); // cut at a segment's start
    const pieces = segs.map((s, k) => trim(trim(s, before(k), true), cut[k], false));
    let d = `M${pt(pieces[0].p0)}`;
    for (let k = 0; k < n; k++) {
      const s = pieces[k];
      d += s.type === 'L' ? ` L${pt(s.p1)}` : ` C${pt(s.c1)} ${pt(s.c2)} ${pt(s.p1)}`;
      const next = k + 1 < n ? k + 1 : closed ? 0 : -1;
      if (cut[k] > 0) d += ` Q${pt(segs[k].p1)} ${pt(pieces[next].p0)}`;
    }
    return closed ? `${d} Z` : d;
  }

  /** rough.js style: drop repeated edges and chain edge-per-subpath drawings into outlines. */
  function chain(subpaths) {
    const seen = [];
    const out = [];
    for (const sp of subpaths) {
      const segs = sp.segs.filter((s) => {
        if (same(s.p0, s.p1) && (s.type === 'L' || (same(s.c1, s.p0) && same(s.c2, s.p0)))) return false;
        const dup = seen.some((o) => same(o.p0, s.p0, JOIN_EPS) && same(o.p1, s.p1, JOIN_EPS)
          && (s.type === 'L') === (o.type === 'L'));
        if (!dup) seen.push(s);
        return !dup;
      });
      if (!segs.length) continue;
      const last = out[out.length - 1];
      if (last && !last.closed && !sp.closed && same(last.segs[last.segs.length - 1].p1, segs[0].p0, JOIN_EPS)) {
        last.segs.push(...segs);
      } else {
        out.push({ segs, closed: sp.closed });
      }
    }
    for (const o of out) {
      if (!o.closed && o.segs.length > 2 && same(o.segs[o.segs.length - 1].p1, o.segs[0].p0, JOIN_EPS)) o.closed = true;
    }
    return out;
  }

  /**
   * Rounded path data for `d`, or null if nothing changed or the path isn't one we handle.
   * `filled`: the path is painted with a fill, which closes open outlines implicitly; close them
   * explicitly so that corner gets rounded too.
   */
  function roundPath(d, radius, { filled = false } = {}) {
    const parsed = parsePath(d);
    if (!parsed || !parsed.length) return null;
    const outlines = chain(parsed.map((sp) => ({ ...sp, segs: sp.segs.map(straighten) })));
    if (filled) {
      for (const o of outlines) {
        const first = o.segs[0].p0; const last = o.segs[o.segs.length - 1].p1;
        if (o.closed || o.segs.length < 2) continue;
        if (!same(first, last, JOIN_EPS)) o.segs.push({ type: 'L', p0: last, p1: first });
        o.closed = true;
      }
    }
    let changed = false;
    const parts = outlines.map((o) => {
      const rounded = roundOutline(o.segs, o.closed, radius);
      if (rounded) { changed = true; return rounded; }
      return plain(o.segs, o.closed);
    });
    return changed ? parts.join(' ') : null;
  }

  function plain(segs, closed) {
    let d = `M${pt(segs[0].p0)}`;
    for (const s of segs) d += s.type === 'L' ? ` L${pt(s.p1)}` : ` C${pt(s.c1)} ${pt(s.c2)} ${pt(s.p1)}`;
    return closed ? `${d} Z` : d;
  }

  /** A <polygon>'s points → rounded path data (null if it has fewer than 3 points). */
  function roundPolygon(points, radius) {
    const nums = String(points).match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)?.map(Number) || [];
    const pts = [];
    for (let k = 0; k + 1 < nums.length; k += 2) {
      const p = { x: nums[k], y: nums[k + 1] };
      if (!pts.length || !same(pts[pts.length - 1], p)) pts.push(p);
    }
    // A polygon that comes back to an earlier vertex (mermaid's subroutine: an inner and an
    // outer box in one outline) is several rings: round each on its own.
    const rings = [];
    let rest = pts;
    for (let found = true; found;) {
      found = false;
      for (let j = 1; j < rest.length && !found; j++) {
        const i = rest.findIndex((p, k) => k < j && same(p, rest[j]));
        if (i >= 0) {
          rings.push(rest.slice(i, j));
          rest = [...rest.slice(0, i), ...rest.slice(j)];
          found = true;
        }
      }
    }
    rings.push(rest);
    const parts = rings.filter((ring) => ring.length >= 3).map((ring) => {
      const segs = ring.map((p, k) => ({ type: 'L', p0: p, p1: ring[(k + 1) % ring.length] }));
      return roundOutline(segs, true, radius) || plain(segs, true);
    });
    return parts.length ? parts.join(' ') : null;
  }

  return { roundPath, roundPolygon, parsePath };
});
