/**
 * Force-directed layout for the graph view (View ▸ Graph). Pure math, no DOM: unit-tested in Node.
 *
 * createLayout(nodes, edges) → layout with
 *   nodes: [{ id, x, y, vx, vy, degree, fixed }] (the given node objects' ids, in order)
 *   tick(alpha): one step; alpha (1 → 0) scales the forces as the layout settles
 *   run(steps): `steps` ticks with alpha cooling from 1
 *   bounds(): { minX, minY, maxX, maxY } of the nodes
 *   nodeAt(x, y, radius): the node within `radius` of (x, y), or null
 * Starting positions are a sunflower spiral (deterministic: the same graph lays out the same way).
 * Forces: springs along edges, repulsion between nearby nodes (a grid keeps it near-linear), and a
 * pull toward the center so unconnected notes don't drift away. A node with `fixed` set (being
 * dragged) keeps its position.
 */
(function (root) {
  const LINK_LENGTH = 60;
  const SPRING = 0.06;
  const REPULSION = 2400;
  const REPEL_RANGE = 180; // nodes further apart than this don't push each other
  const GRAVITY = 0.012;
  const DAMPING = 0.55;
  const MAX_SPEED = 40;

  function createLayout(nodeList, edgeList) {
    const golden = Math.PI * (3 - Math.sqrt(5));
    const nodes = nodeList.map((n, i) => {
      const r = 18 * Math.sqrt(i + 0.5);
      return { id: n.id, x: r * Math.cos(i * golden), y: r * Math.sin(i * golden), vx: 0, vy: 0, degree: 0, fixed: false };
    });
    const index = new Map(nodes.map((n, i) => [n.id, i]));
    const edges = [];
    for (const e of edgeList) {
      const a = index.get(e.source);
      const b = index.get(e.target);
      if (a === undefined || b === undefined || a === b) continue;
      edges.push([a, b]);
      nodes[a].degree += 1;
      nodes[b].degree += 1;
    }

    function repel(alpha) {
      const grid = new Map();
      const cell = (v) => Math.floor(v / REPEL_RANGE);
      nodes.forEach((n, i) => {
        const key = `${cell(n.x)},${cell(n.y)}`;
        const list = grid.get(key);
        if (list) list.push(i); else grid.set(key, [i]);
      });
      const range2 = REPEL_RANGE * REPEL_RANGE;
      nodes.forEach((a, i) => {
        const cx = cell(a.x);
        const cy = cell(a.y);
        for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
          for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
            for (const j of grid.get(`${gx},${gy}`) || []) {
              if (j <= i) continue;
              const b = nodes[j];
              let dx = a.x - b.x;
              let dy = a.y - b.y;
              let d2 = dx * dx + dy * dy;
              if (d2 > range2) continue;
              if (d2 < 0.01) { dx = ((i * 7919 + j) % 13) - 6 || 1; dy = ((j * 104729 + i) % 11) - 5 || 1; d2 = dx * dx + dy * dy; }
              const f = (REPULSION * alpha) / d2;
              const d = Math.sqrt(d2);
              const fx = (dx / d) * f;
              const fy = (dy / d) * f;
              a.vx += fx; a.vy += fy;
              b.vx -= fx; b.vy -= fy;
            }
          }
        }
      });
    }

    function tick(alpha = 1) {
      repel(alpha);
      for (const [i, j] of edges) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = (d - LINK_LENGTH) * SPRING * alpha;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        // Hubs move less than leaves: split the pull by degree.
        const wa = b.degree / (a.degree + b.degree);
        a.vx += fx * wa; a.vy += fy * wa;
        b.vx -= fx * (1 - wa); b.vy -= fy * (1 - wa);
      }
      for (const n of nodes) {
        n.vx -= n.x * GRAVITY * alpha * (n.degree ? 1 : 2);
        n.vy -= n.y * GRAVITY * alpha * (n.degree ? 1 : 2);
        if (n.fixed) { n.vx = 0; n.vy = 0; continue; }
        n.vx *= DAMPING;
        n.vy *= DAMPING;
        const speed = Math.hypot(n.vx, n.vy);
        if (speed > MAX_SPEED) { n.vx *= MAX_SPEED / speed; n.vy *= MAX_SPEED / speed; }
        n.x += n.vx;
        n.y += n.vy;
      }
    }

    function run(steps) {
      for (let s = 0; s < steps; s += 1) tick(1 - s / steps);
    }

    function bounds() {
      if (!nodes.length) return { minX: -1, minY: -1, maxX: 1, maxY: 1 };
      let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
      for (const n of nodes) {
        minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y);
      }
      return { minX, minY, maxX, maxY };
    }

    function nodeAt(x, y, radius) {
      let best = null;
      let bestD = radius * radius;
      for (const n of nodes) {
        const d = (n.x - x) ** 2 + (n.y - y) ** 2;
        if (d <= bestD) { best = n; bestD = d; }
      }
      return best;
    }

    return { nodes, edges, index, tick, run, bounds, nodeAt };
  }

  /** The ids within `depth` links of `id` (either direction), for the local graph. */
  function neighborhood(edges, id, depth) {
    const adjacent = new Map();
    const add = (a, b) => { if (!adjacent.has(a)) adjacent.set(a, new Set()); adjacent.get(a).add(b); };
    for (const e of edges) { add(e.source, e.target); add(e.target, e.source); }
    const seen = new Set([id]);
    let frontier = [id];
    for (let d = 0; d < depth; d += 1) {
      const next = [];
      for (const n of frontier) for (const m of adjacent.get(n) || []) if (!seen.has(m)) { seen.add(m); next.push(m); }
      frontier = next;
    }
    return seen;
  }

  const api = { createLayout, neighborhood };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GraphLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
