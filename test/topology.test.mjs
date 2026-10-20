import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTopology, edgeKey, isConnected } from '../shared/topology.mjs';
import { MeshClient } from '../src/mesh.js';
import { KIND, parsePacket } from '../src/packet.js';

function verify(graph, exclusions = new Set()) {
  for (const [id, neighbors] of graph) {
    assert.ok(neighbors.size <= 4, `${id} exceeds degree four`);
    assert.ok(!neighbors.has(id));
    for (const neighbor of neighbors) {
      assert.ok(graph.get(neighbor).has(id), 'assignment is symmetric');
      assert.ok(!exclusions.has(edgeKey(id, neighbor)), 'failed links stay excluded');
    }
  }
}

test('rooms of one through ten have deterministic connected bounded-degree overlays', () => {
  for (let size = 1; size <= 10; size++) {
    const ids = Array.from({ length: size }, (_, i) => `peer-${i}`);
    const graph = buildTopology(ids);
    verify(graph);
    assert.ok(isConnected(graph));
    assert.deepEqual(graph, buildTopology(ids.toReversed()));
    if (size > 2) for (const neighbors of graph.values()) assert.ok(neighbors.size >= 2);
  }
});

test('every single and pair of failed links is repaired in rooms of four through ten', () => {
  for (let size = 4; size <= 10; size++) {
    const ids = Array.from({ length: size }, (_, i) => `peer-${i}`);
    const original = buildTopology(ids);
    const edges = [...new Set([...original].flatMap(([id, neighbors]) => [...neighbors].map(neighbor => edgeKey(id, neighbor))))];
    for (let i = 0; i < edges.length; i++) {
      for (let j = i; j < edges.length; j++) {
        const failures = new Set([edges[i], edges[j]]);
        const graph = buildTopology(ids, { failedEdges: failures });
        verify(graph, failures);
        assert.ok(isConnected(graph), `room ${size} split after ${[...failures].join(', ')}`);
      }
    }
  }
});

test('an impossible link is excluded even when no replacement exists', () => {
  const failures = new Set([edgeKey('a', 'b')]);
  const graph = buildTopology(['a', 'b'], { failedEdges: failures });
  verify(graph, failures);
  assert.equal(isConnected(graph), false);
});

test('repair rearranges a saturated bridge instead of leaving a repairable partition', () => {
  const ids = Array.from({ length: 10 }, (_, i) => String(i));
  const allowed = new Set([[0, 1], [1, 7], [2, 7], [3, 6], [3, 8], [4, 5], [4, 6], [4, 8], [5, 6], [5, 7], [6, 7], [7, 8], [7, 9]].map(([a, b]) => edgeKey(String(a), String(b))));
  const failures = new Set();
  for (let a = 0; a < 10; a++) for (let b = a + 1; b < 10; b++) {
    const edge = edgeKey(String(a), String(b));
    if (!allowed.has(edge)) failures.add(edge);
  }
  const graph = buildTopology(ids, { failedEdges: failures });
  verify(graph, failures);
  assert.ok(isConnected(graph));
});

test('every possible five-peer physical graph is connected exactly when its overlay can be connected', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const edges = [];
  for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) edges.push([ids[a], ids[b]]);
  for (let mask = 0; mask < 1 << edges.length; mask++) {
    const failures = new Set();
    const physical = new Map(ids.map(id => [id, new Set()]));
    edges.forEach(([a, b], i) => {
      if (mask & (1 << i)) { physical.get(a).add(b); physical.get(b).add(a); }
      else failures.add(edgeKey(a, b));
    });
    const overlay = buildTopology(ids, { failedEdges: failures });
    verify(overlay, failures);
    assert.equal(isConnected(overlay), isConnected(physical), `physical graph ${mask}`);
  }
});

test('five thousand seeded ten-peer failure graphs preserve a feasible bounded spanning tree', () => {
  let seed = 4201;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const ids = Array.from({ length: 10 }, (_, i) => `peer-${i}`);
  for (let iteration = 0; iteration < 5000; iteration++) {
    const allowed = new Set(), degrees = ids.map(() => 0);
    for (let i = 1; i < 10; i++) {
      const possible = Array.from({ length: i }, (_, j) => j).filter(j => degrees[j] < 4);
      const parent = possible[Math.floor(random() * possible.length)];
      allowed.add(edgeKey(ids[i], ids[parent]));
      degrees[i]++; degrees[parent]++;
    }
    const failures = new Set();
    for (let a = 0; a < 10; a++) for (let b = a + 1; b < 10; b++) {
      const edge = edgeKey(ids[a], ids[b]);
      if (!allowed.has(edge) && random() < 0.8) failures.add(edge);
    }
    const graph = buildTopology(ids, { failedEdges: failures });
    verify(graph, failures);
    assert.ok(isConnected(graph), `seeded failure graph ${iteration}`);
  }
});

test('soft degree-three chords are deterministic in rooms of seven through ten', () => {
  let seed = 59;
  for (let size = 7; size <= 10; size++) {
    const ids = Array.from({ length: size }, (_, index) => `peer-${index}`);
    const options = { maxDegree: 4, targetDegree: 3, preferredChordDistance: Math.floor(size / 2) };
    const expected = buildTopology(ids, options);
    verify(expected);
    assert.ok(isConnected(expected));
    for (const neighbors of expected.values()) assert.ok(neighbors.size <= 3);
    for (let iteration = 0; iteration < 40; iteration++) {
      const permutation = [...ids];
      for (let index = size - 1; index > 0; index--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const other = seed % (index + 1);
        [permutation[index], permutation[other]] = [permutation[other], permutation[index]];
      }
      assert.deepEqual(buildTopology(permutation, options), expected);
    }
    if (size === 10) {
      assert.equal([...expected.values()].reduce((sum, neighbors) => sum + neighbors.size, 0) / 2, 15);
      for (const source of ids) {
        const distances = new Map([[source, 0]]), queue = [source];
        for (const id of queue) for (const peer of expected.get(id)) if (!distances.has(peer)) {
          distances.set(peer, distances.get(id) + 1); queue.push(peer);
        }
        assert.equal(distances.size, 10);
        assert.ok(Math.max(...distances.values()) <= 3);
      }
    }
  }
});

test('connectivity repair can exceed the soft target when four branches require it', () => {
  const ids = Array.from({ length: 10 }, (_, index) => `peer-${index}`);
  const allowed = new Set([[0, 1], [1, 2], [0, 3], [3, 4], [0, 5], [5, 6], [0, 7], [7, 8], [8, 9]].map(([a, b]) => edgeKey(ids[a], ids[b])));
  const failedEdges = new Set();
  for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
    const edge = edgeKey(ids[a], ids[b]);
    if (!allowed.has(edge)) failedEdges.add(edge);
  }
  const graph = buildTopology(ids, { failedEdges, maxDegree: 4, targetDegree: 3, preferredChordDistance: 5 });
  verify(graph, failedEdges);
  assert.ok(isConnected(graph));
  assert.equal(graph.get(ids[0]).size, 4, 'the soft chord target cannot prevent the necessary fourth bridge');
  assert.equal(isConnected(buildTopology(ids, { failedEdges, maxDegree: 3 })), false, 'a hard cap of three cannot connect this physical tree');
});

test('ten degree-three gossip peers deliver every origin with exactly twenty-one sends each', () => {
  const deliveries = [], transmissions = new Map();
  const nodes = Array.from({ length: 10 }, (_, index) => {
    const mesh = new MeshClient();
    mesh.id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    mesh.wantConnected = true;
    mesh.delivered = new Map();
    mesh.media = { receive: frame => mesh.delivered.set(frame.origin, (mesh.delivered.get(frame.origin) || 0) + 1) };
    return mesh;
  });
  const graph = buildTopology(nodes.map(node => node.id), { targetDegree: 3, preferredChordDistance: 5 });
  const byId = new Map(nodes.map(node => [node.id, node]));
  for (const node of nodes) {
    node.peers = new Map(nodes.filter(peer => peer !== node).map(peer => [peer.id, { id: peer.id }]));
    for (const id of graph.get(node.id)) {
      node.neighbors.add(id);
      node.links.set(id, { channel: { readyState: 'open', bufferedAmount: 0, send: buffer => {
        deliveries.push({ from: node.id, to: byId.get(id), buffer: buffer.slice(0) });
      } } });
    }
    assert.equal(node.links.size, 3);
    node.publish({ kind: KIND.OPUS, payload: new Uint8Array(120), sampleRate: 16000 });
  }
  // Count originating and forwarded packets using the actual MeshClient path.
  for (let index = 0; index < deliveries.length; index++) {
    assert.ok(index < 500, 'first-copy suppression terminates forwarding');
    const { from, to, buffer } = deliveries[index];
    const origin = parsePacket(buffer).origin;
    transmissions.set(origin, (transmissions.get(origin) || 0) + 1);
    to.receivePacket(from, buffer);
  }
  assert.equal(deliveries.length, 210);
  for (const node of nodes) {
    assert.equal(transmissions.get(node.id), 21);
    assert.equal(node.delivered.size, 9);
    for (const [origin, count] of node.delivered) { assert.notEqual(origin, node.id); assert.equal(count, 1); }
  }
});
