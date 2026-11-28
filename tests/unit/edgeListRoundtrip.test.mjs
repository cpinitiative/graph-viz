import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { SCRIPT_EXAMPLES } from '../../src/components/visualizers/Graphs/graphStudio/data/scriptExamples.js';
import {
  exportEdgeListText,
  parseEdgeListText,
} from '../../src/components/visualizers/Graphs/graphStudio/graphStudioUtils.js';

const getTopology = graph =>
  graph.edges.map(edge => ({
    from: Number(edge.from),
    to: Number(edge.to),
    label: edge.label,
  }));

test('an empty graph round-trips through Edge List', () => {
  const graph = { nodes: [], edges: [] };
  assert.deepEqual(parseEdgeListText(exportEdgeListText(graph)).graph, graph);
  assert.throws(() => parseEdgeListText('-1 0'), /Header n/);
  assert.throws(() => parseEdgeListText('0 1\n0 0'), /out of range/);
});

test('Dijkstra preserves zero weights and rejects imported negative weights', () => {
  const { code } = SCRIPT_EXAMPLES.find(example => example.id === 'dijkstra');
  const { graph } = parseEdgeListText('3 3\n0 1 2\n0 2 5\n2 1 -4');
  graph.edges.forEach(edge => {
    edge.directed = true;
  });
  // An imported project can retain an older weight after the label is edited.
  graph.edges[2].weight = 7;
  const descriptions = [];
  const api = {
    graph,
    push: event => descriptions.push(event.description),
    edge() {},
    visited() {},
  };
  assert.throws(() => runInNewContext(code, { api }), /e2 has weight -4/);
  assert.deepEqual(descriptions, []);

  graph.edges[0].label = '0';
  graph.edges[1].label = '5th';
  graph.edges[2].label = '';
  runInNewContext(code, { api });
  assert.ok(descriptions.includes('Settle 1 at distance 0'));
  assert.ok(descriptions.includes('Settle 2 at distance 1'));

  descriptions.length = 0;
  graph.edges[1].label = 'toll';
  graph.edges[1].weight = 6;
  runInNewContext(code, { api });
  assert.ok(descriptions.includes('Settle 2 at distance 6'));
  graph.edges[1].weight = -2;
  assert.throws(() => runInNewContext(code, { api }), /e1 has weight -2/);
});

test('the Multi-Edge / Loop export is valid strict input', () => {
  const graph = {
    nodes: [0, 1, 2].map(id => ({ id })),
    edges: [
      { from: 0, to: 1, label: 'Path 1' },
      { from: 0, to: 1, label: 'Path 2' },
      { from: 0, to: 1, label: 'Path 3' },
      { from: 1, to: 1, label: 'Loop' },
      { from: 1, to: 2, label: 'To C' },
      { from: 2, to: 0, label: 'Back to A' },
    ],
  };

  const exported = exportEdgeListText(graph);
  assert.equal(
    exported,
    ['3 6', '0 1', '0 1', '0 1', '1 1', '1 2', '2 0'].join('\n')
  );
  assert.deepEqual(getTopology(parseEdgeListText(exported).graph), [
    { from: 0, to: 1, label: '' },
    { from: 0, to: 1, label: '' },
    { from: 0, to: 1, label: '' },
    { from: 1, to: 1, label: '' },
    { from: 1, to: 2, label: '' },
    { from: 2, to: 0, label: '' },
  ]);
});

test('edge-list export remaps node IDs and preserves only parser-safe weights', () => {
  const graph = {
    nodes: [{ id: 'A' }, { id: 42 }, { id: 'tail' }],
    edges: [
      { from: 'A', to: 42, label: '-3.5' },
      { from: 42, to: 'tail', label: '.75' },
      { from: 'tail', to: 'A', label: '1e3' },
      { from: 'A', to: 'missing', label: '2' },
    ],
  };

  const exported = exportEdgeListText(graph);
  assert.equal(exported, ['3 3', '0 1 -3.5', '1 2 .75', '2 0'].join('\n'));
  assert.deepEqual(getTopology(parseEdgeListText(exported).graph), [
    { from: 0, to: 1, label: '-3.5' },
    { from: 1, to: 2, label: '.75' },
    { from: 2, to: 0, label: '' },
  ]);
});
