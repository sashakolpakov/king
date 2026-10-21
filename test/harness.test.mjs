import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { sputnikNames, singleFlight, createSputnikContexts } from '../scripts/sputnik.mjs';
import { selectOwnedPage } from '../scripts/live-test.mjs';

test('Sputnik name configuration preserves single-peer mode and distinct control files', () => {
  assert.deepEqual(sputnikNames({}), ['Sputnik']);
  assert.deepEqual(sputnikNames({ KINGRT_SPUTNIK_NAME: 'My peer' }), ['My peer']);
  assert.deepEqual(sputnikNames({ KINGRT_SPUTNIK_NAMES: 'Sputnik1, Sputnik2' }), ['Sputnik1', 'Sputnik2']);
  for (const names of ['', 'A,', 'A,B,C', 'Sputnik,sputnik', 'My peer,My-peer', 'x'.repeat(41)]) {
    assert.throws(() => sputnikNames({ KINGRT_SPUTNIK_NAMES: names }), /one or two distinct/);
  }
});

test('two Sputniks create one page per isolated context in the supplied browser', async () => {
  const contexts = [], initialized = [];
  const browser = { async newContext() {
    const context = { pages: [], async newPage() { const page = {}; this.pages.push(page); return page; }, async close() {} };
    contexts.push(context); return context;
  } };
  const peers = await createSputnikContexts(browser, ['Sputnik1', 'Sputnik2'], async peer => initialized.push(peer.name));
  assert.deepEqual(initialized, ['Sputnik1', 'Sputnik2']);
  assert.equal(contexts.length, 2);
  assert.notEqual(peers[0].context, peers[1].context);
  assert.notEqual(peers[0].page, peers[1].page);
  assert.ok(contexts.every(context => context.pages.length === 1));
});

test('failed Sputnik initialization closes every context already created', async () => {
  let created = 0, closed = 0;
  const browser = { async newContext() {
    created++;
    return { async newPage() { return {}; }, async close() { closed++; } };
  } };
  await assert.rejects(createSputnikContexts(browser, ['Sputnik1', 'Sputnik2'], async peer => {
    if (peer.name === 'Sputnik2') throw Error('Synthetic setup failed');
  }), /Synthetic setup failed/);
  assert.equal(created, 2); assert.equal(closed, 2);
});

test('slow monitoring does not overlap and a failed sample allows a later retry', async () => {
  let release, calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const run = singleFlight(async () => { calls++; if (calls === 1) await pending; else if (calls === 2) throw Error('Sample failed'); });
  const first = run(); await run(); await run();
  assert.equal(calls, 1);
  release(); await first;
  await assert.rejects(run(), /Sample failed/);
  await run(); assert.equal(calls, 3);
});

test('closed live pages retarget only another owned page in the same call', () => {
  const url = 'http://localhost:8080/?room=friends';
  const make = (address = url, closed = false) => ({ url: () => address, isClosed: () => closed });
  const old = make(url, true), current = make(), replacement = make();
  const foreign = make('https://example.org/?room=friends'), wrongRoom = make('http://localhost:8080/?room=other');
  assert.equal(selectOwnedPage([current, replacement], current, url), current);
  assert.equal(selectOwnedPage([old, foreign, wrongRoom, replacement], old, url), replacement);
  assert.equal(selectOwnedPage([old, foreign, wrongRoom], old, url), null);
  assert.equal(selectOwnedPage([], replacement, url), null, 'a matching page from outside the owned context must not be selected');
});

test('gallery draws unchanged geometry without clearing the canvas and closes discarded frames', async () => {
  const source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  const start = source.indexOf("mesh.addEventListener('frame',");
  const handlerSource = source.slice(start, source.indexOf("mesh.addEventListener('stats',", start));
  let handler, width = 320, height = 192, resizes = 0, draws = 0, closes = 0, rendered = 0;
  const canvas = { get width() { return width; }, set width(value) { width = value; resizes++; },
    get height() { return height; }, set height(value) { height = value; resizes++; },
    getContext: () => ({ drawImage() { draws++; } }), dataset: {} };
  const tile = { canvas, frames: 0 };
  runInNewContext(handlerSource, { tiles: new Map([['2', tile]]), peers: [{ id: '2', camera: true }],
    mesh: { addEventListener(_event, value) { handler = value; }, markRendered() { rendered++; } } });
  const frame = (w = 320, h = 192) => ({ width: w, height: h, close() { closes++; } });
  handler({ detail: { peerId: '2', frame: frame() } });
  handler({ detail: { peerId: '2', frame: frame() } });
  assert.equal(resizes, 0); assert.equal(draws, 2); assert.equal(rendered, 2);
  handler({ detail: { peerId: '2', frame: frame(160, 96) } });
  assert.equal(resizes, 2); assert.equal(width, 160); assert.equal(height, 96);
  handler({ detail: { peerId: 'departed', frame: frame() } });
  assert.equal(closes, 4); assert.equal(draws, 3);
});
