/** Stable, undirected edge identity shared by topology and coordinator. */
export function edgeKey(a, b) {
  return JSON.stringify(a < b ? [a, b] : [b, a]);
}

/**
 * Build a bounded-degree overlay. A cycle keeps churn local; short chords give
 * media more than one route. targetDegree limits optional chords; connectivity
 * repair may use maxDegree. Excluded links stay out until their reports expire.
 * If exclusions split the cycle, connect the components before adding chords.
 */
export function buildTopology(peerIds, { failedEdges = new Set(), maxDegree = 4, targetDegree = maxDegree, preferredChordDistance = 2 } = {}) {
  if (!Number.isSafeInteger(targetDegree) || targetDegree < 1) throw new TypeError('targetDegree must be a positive integer');
  if (!Number.isSafeInteger(preferredChordDistance) || preferredChordDistance < 2) throw new TypeError('preferredChordDistance must be an integer of at least two');
  const ids = [...new Set(peerIds)].sort();
  let graph = new Map(ids.map(id => [id, new Set()]));
  const limit = Math.min(Math.max(1, maxDegree), Math.max(1, ids.length - 1));
  const available = (a, b) => a !== b && !failedEdges.has(edgeKey(a, b));
  const add = (a, b) => {
    if (!available(a, b) || graph.get(a).has(b) || graph.get(a).size >= limit || graph.get(b).size >= limit) return false;
    graph.get(a).add(b);
    graph.get(b).add(a);
    return true;
  };
  for (let i = 0; i < ids.length; i++) add(ids[i], ids[(i + 1) % ids.length]);

  const components = () => {
    const result = [];
    const remaining = new Set(ids);
    while (remaining.size) {
      const component = new Set();
      const queue = [remaining.values().next().value];
      for (const id of queue) {
        if (!remaining.delete(id)) continue;
        component.add(id);
        queue.push(...graph.get(id));
      }
      result.push(component);
    }
    return result;
  };
  while (true) {
    const groups = components();
    if (groups.length <= 1) break;
    const membership = new Map(groups.flatMap((group, index) => [...group].map(id => [id, index])));
    const candidates = [];
    for (let a = 0; a < ids.length; a++) {
      for (let b = a + 1; b < ids.length; b++) {
        if (membership.get(ids[a]) !== membership.get(ids[b]) && available(ids[a], ids[b])) candidates.push([ids[a], ids[b]]);
      }
    }
    candidates.sort((a, b) => (graph.get(a[0]).size + graph.get(a[1]).size) - (graph.get(b[0]).size + graph.get(b[1]).size));
    if (!candidates.some(([a, b]) => add(a, b))) break;
  }
  // With several exclusions, a saturated vertex can prevent the greedy cycle
  // repair from using a necessary bridge. Search a bounded-degree spanning
  // tree before declaring a partition. Rooms are limited to ten vertices.
  if (!isConnected(graph) && ids.length <= 10) {
    const allowed = ids.map(a => ids.map((b, index) => available(a, b) ? index : -1).filter(index => index >= 0));
    const tree = new Map(ids.map(id => [id, new Set()]));
    const degrees = ids.map(() => 0);
    const seen = new Set();
    const all = (1 << ids.length) - 1;
    const search = mask => {
      if (mask === all) return true;
      const state = `${mask}:${degrees.join(',')}`;
      if (seen.has(state)) return false;
      seen.add(state);
      // Every unvisited component needs at least one usable crossing edge.
      const reachable = new Set();
      const queue = [];
      for (let a = 0; a < ids.length; a++) if ((mask & (1 << a)) && degrees[a] < limit) {
        for (const b of allowed[a]) if (!(mask & (1 << b))) queue.push(b);
      }
      for (const b of queue) {
        if (reachable.has(b)) continue;
        reachable.add(b);
        for (const next of allowed[b]) if (!(mask & (1 << next))) queue.push(next);
      }
      if (reachable.size + degrees.filter((_, i) => mask & (1 << i)).length !== ids.length) return false;
      const edges = [];
      for (let a = 0; a < ids.length; a++) if ((mask & (1 << a)) && degrees[a] < limit) {
        for (const b of allowed[a]) if (!(mask & (1 << b))) edges.push([a, b]);
      }
      edges.sort(([a, b], [c, d]) => allowed[b].length - allowed[d].length || degrees[a] - degrees[c] || a - c || b - d);
      for (const [a, b] of edges) {
        degrees[a]++; degrees[b]++;
        tree.get(ids[a]).add(ids[b]); tree.get(ids[b]).add(ids[a]);
        if (search(mask | (1 << b))) return true;
        tree.get(ids[a]).delete(ids[b]); tree.get(ids[b]).delete(ids[a]);
        degrees[a]--; degrees[b]--;
      }
      return false;
    };
    if (ids.length && search(1)) graph = tree;
  }
  // Chords are optional redundancy. An opposite matching gives even-sized
  // rooms a regular degree-three overlay while repair retains the hard cap.
  const chordLimit = Math.min(limit, targetDegree);
  const distances = new Set([preferredChordDistance, ...Array.from({ length: Math.max(0, ids.length - 2) }, (_, index) => index + 2)]);
  for (const distance of distances) {
    for (let i = 0; i < ids.length; i++) {
      const a = ids[i], b = ids[(i + distance) % ids.length];
      if (graph.get(a).size < chordLimit && graph.get(b).size < chordLimit) add(a, b);
    }
  }
  return graph;
}

export function isConnected(graph) {
  if (!graph.size) return true;
  const seen = new Set();
  const queue = [graph.keys().next().value];
  for (const id of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...graph.get(id));
  }
  return seen.size === graph.size;
}
