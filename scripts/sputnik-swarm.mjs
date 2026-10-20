import { chromium } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installSyntheticPeer } from './synthetic-peer.mjs';

const root = resolve(import.meta.dirname, '..');
const isId = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const session = JSON.parse(await readFile(join(root, '.kingrt/live-session.json'), 'utf8'));
const endpoint = new URL(process.env.KINGRT_SWARM_URL || session.local);
if (!process.env.KINGRT_SWARM_URL) endpoint.searchParams.set('room', 'sputnik-local');
const room = endpoint.searchParams.get('room');
if (!['http:', 'https:'].includes(endpoint.protocol) || !/^[a-zA-Z0-9_-]{1,80}$/.test(room || '')) throw new Error('Set KINGRT_SWARM_URL to the current browser room URL');
const baselineIds = (process.env.KINGRT_SWARM_EXPECTED_IDS || '').split(',').map(value => value.trim()).filter(Boolean);
if (baselineIds.length !== 2 || new Set(baselineIds).size !== 2 || !baselineIds.every(isId)) throw new Error('KINGRT_SWARM_EXPECTED_IDS must contain the current human UUID and seed Sputnik UUID, separated by a comma');
const [humanId, seedId] = baselineIds;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const directory = resolve(process.env.KINGRT_SWARM_DIRECTORY || join(root, 'test-results', `swarm-${stamp}`));
await mkdir(directory, { recursive: true });
const controlPath = resolve(process.env.KINGRT_SWARM_CONTROL || join(directory, 'control.jsonl'));
await writeFile(controlPath, '', { flag: 'wx', mode: 0o600 });
const log = createWriteStream(join(directory, 'events.jsonl'), { flags: 'a', mode: 0o600 });
const proofPath = join(root, 'test-results/swarm-proof.json');
const browsers = [], bots = [], commands = [], pageErrors = [];
let consumed = 0, stopping = false, reading = false, controlTimer, maxTimer;
const proof = { started: new Date().toISOString(), status: 'waiting', scope: 'One Mac; up to three additional sandboxed Chrome processes. At ten participants, eight owned synthetic receivers plus the seed log are instrumented; the human receiver is not instrumented by this harness.',
  room, url: endpoint.href, baselineIds: { human: humanId, seed: seedId }, controls: controlPath,
  requiredOperatorPreflight: 'Verify the real human alone before starting the existing seed; this harness validates the later human-plus-seed roster, not the earlier human-only stage.',
  syntheticAudio: 'Silent generated input using the negotiated room codec; no microphone capture or recording',
  videoTargets: { threeParticipantVP8FPS: 12, tenParticipantVP8FPS: 8, jpegMaxFPS: 8, reportOnly: true },
  qualityGates: { realCompletedAudioBuffersPerSecond: 18, decodedVideoFPS: 4, renderedVideoFPS: 4, concealmentCountsAsRealAudio: false },
  stages: [], recovery: {}, pageErrors, sourceChanges: false };
const record = value => { if (!log.writableEnded) log.write(JSON.stringify({ at: Date.now(), ...value }) + '\n'); };
async function save() {
  const body = JSON.stringify(proof, null, 2);
  await writeFile(proofPath, body, { mode: 0o600 }); await writeFile(join(directory, 'proof.json'), body, { mode: 0o600 });
}
function check(condition, message) { if (!condition) throw new Error(message); }
async function health() {
  const response = await fetch(new URL('/health', endpoint), { signal: AbortSignal.timeout(5000) });
  check(response.ok, `Head health HTTP ${response.status}`);
  const value = await response.json(); check(value.mediaRelay === false, 'Head reports mediaRelay other than false'); return value;
}
async function cpuSnapshot() {
  return Promise.all(browsers.map(async (browser, index) => {
    try {
      const { processInfo } = await browser.cdp.send('SystemInfo.getProcessInfo');
      return { browser: index, at: Date.now(), processes: processInfo.map(value => ({ id: value.id, type: value.type, cpuTime: value.cpuTime })) };
    } catch (error) { return { browser: index, at: Date.now(), unavailable: error.name }; }
  }));
}
async function seedSnapshot() {
  try {
    const data = await readFile(join(session.directory, 'sputnik.jsonl'), 'utf8');
    const lines = data.slice(-4 * 1024 * 1024).trim().split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      let entry; try { entry = JSON.parse(lines[index]); } catch { continue; }
      const snapshot = entry.snapshot;
      if (entry.event !== 'snapshot' || snapshot?.id !== seedId) continue;
      if (Date.now() - (snapshot.at || Date.parse(entry.time)) > 15000) return null;
      const rendered = (snapshot.media?.video || []).map(video => ({ peerId: video.peerId, frames: video.decoded,
        lastAt: snapshot.peers.find(peer => peer.id === video.peerId)?.lastRenderedAt || video.lastDecodedAt }));
      return { id: seedId, at: snapshot.at, name: 'Existing seed', source: 'seed-log', renderEvidence: 'Decoded outputs delivered, marked, and closed by the existing seed; no canvas draw is asserted',
        diagnostics: snapshot, network: snapshot.network || null, rendered, errors: [] };
    }
  } catch {}
  return null;
}
async function collect(activeBots = bots.filter(bot => bot.active)) {
  const own = await Promise.all(activeBots.map(async bot => {
    const value = await bot.page.evaluate(() => window.__swarm.snapshot());
    value.source = 'owned-context'; value.renderEvidence = 'Decoded frame drawn to canvas before markRendered and close';
    bot.id = value.id; return value;
  }));
  const seed = await seedSnapshot();
  return { at: Date.now(), own, seed, cpu: await cpuSnapshot() };
}
function expectedIds(activeBots = bots.filter(bot => bot.active)) { return [...baselineIds, ...activeBots.map(bot => bot.id)]; }
function origins(snapshot) {
  const audio = new Map((snapshot.diagnostics.media?.audio || []).map(value => [value.peerId, value]));
  const video = new Map((snapshot.diagnostics.media?.video || []).map(value => [value.peerId, value]));
  const rendered = new Map((snapshot.rendered || []).map(value => [value.peerId, value]));
  return new Map(snapshot.diagnostics.peers.map(peer => [peer.id, { audio: audio.get(peer.id), video: video.get(peer.id), rendered: rendered.get(peer.id) }]));
}
function readiness(snapshot, ids) {
  const expected = ids.filter(id => id !== snapshot.id), actual = snapshot.diagnostics.peers.map(peer => peer.id);
  if (actual.length !== expected.length || expected.some(id => !actual.includes(id))) return 'roster mismatch';
  if (snapshot.diagnostics.links.length > 4 || snapshot.diagnostics.stats.channels > 4) return 'degree exceeds four';
  const byOrigin = origins(snapshot);
  for (const id of expected) {
    const value = byOrigin.get(id);
    if (!value?.audio?.received || !value.audio.completed || !value.video?.decoded || !value.rendered?.frames) return `missing real audio/video origin ${id}`;
    const observedAt = snapshot.at;
    if (!Number.isFinite(observedAt) || Date.now() - observedAt > 15000) return 'receiver snapshot is stale';
    if (![value.audio.lastReceivedAt, value.audio.lastCompletedAt, value.rendered.lastAt].every(Number.isFinite) ||
      observedAt - value.audio.lastReceivedAt > 3000 || observedAt - value.audio.lastCompletedAt > 3000 || observedAt - value.rendered.lastAt > 5000) return `stale audio/video origin ${id}`;
  }
  return null;
}
async function waitReady(activeBots, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  let reasons = [];
  while (!stopping && Date.now() < deadline) {
    const sample = await collect(activeBots), ids = expectedIds(activeBots);
    reasons = [...sample.own, ...(sample.seed ? [sample.seed] : [])].map(value => ({ id: value.id, reason: readiness(value, ids) })).filter(value => value.reason);
    if (!sample.seed) reasons.push({ id: seedId, reason: 'fresh seed snapshot missing' });
    record({ event: 'readiness', label, reasons, sample });
    if (!reasons.length) return sample;
    await delay(2000);
  }
  throw new Error(`${label} did not converge: ${JSON.stringify(reasons)}`);
}
async function launchBrowsers(required) {
  for (let index = browsers.length; index < required; index++) {
    const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true,
      args: ['--enable-automation', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
    const owned = { browser, cdp: null };
    browsers.push(owned);
    const cdp = await browser.newBrowserCDPSession();
    owned.cdp = cdp;
    const version = await cdp.send('Browser.getVersion');
    const commandLine = await cdp.send('Browser.getBrowserCommandLine');
    check(!commandLine.arguments.includes('--no-sandbox'), 'Chrome sandbox was disabled');
    record({ event: 'browser-start', index, version: version.product, sandbox: true });
  }
}
async function addBot(index) {
  const browserIndex = index % 3;
  const context = await browsers[browserIndex].browser.newContext({ viewport: { width: 900, height: 650 } });
  const page = await context.newPage();
  page.on('pageerror', error => { pageErrors.push({ bot: index + 1, at: Date.now(), message: error.message.slice(0, 500) }); record({ event: 'page-error', bot: index + 1, message: error.message.slice(0, 500) }); });
  await page.goto(endpoint.href);
  const bot = { index, name: `Swarm ${index + 1}`, browserIndex, context, page, active: true };
  bots.push(bot);
  const joined = await installSyntheticPeer(page, { name: bot.name, room }); bot.id = joined.id;
  if (index === 0) {
    check(joined.peers.length === 2 && baselineIds.every(id => joined.peers.some(peer => peer.id === id)), 'Preflight roster differs from the two expected live participants; refusing to add more load');
    check(joined.peers.some(peer => /^sputnik(?:$|[ -])/i.test(peer.name)), 'The expected seed Sputnik is absent');
    proof.preflight = { at: Date.now(), expectedExistingIds: baselineIds, actualExistingIds: joined.peers.map(peer => peer.id), passed: true };
  }
  record({ event: 'bot-joined', bot: index + 1, id: bot.id, browserIndex });
}
function cpuDeltas(start, end) {
  return end.map(value => {
    const before = start.find(item => item.browser === value.browser);
    if (!before?.processes || !value.processes) return { browser: value.browser, unavailable: value.unavailable || before?.unavailable || 'unknown' };
    const durationSeconds = (value.at - before.at) / 1000;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return { browser: value.browser, unavailable: 'invalid CPU sampling interval' };
    const old = new Map(before.processes.map(process => [process.id, process.cpuTime]));
    const current = new Set(value.processes.map(process => process.id));
    const delta = value.processes.reduce((sum, process) => sum + Math.max(0, process.cpuTime - (old.get(process.id) || 0)), 0);
    const exited = before.processes.filter(process => !current.has(process.id)).length;
    return { browser: value.browser, durationSeconds, processCount: value.processes.length, cpuSeconds: delta, percentOfOneCore: delta / durationSeconds * 100, exitedProcesses: exited,
      scope: 'Only processes owned by this harness Chrome instance; excludes the human browser, seed Chrome, head, and other applications', lowerBoundIfProcessesExited: exited > 0 };
  });
}
function nominalVideoFPS(participants, codec) {
  const fps = participants >= 7 ? 8 : participants >= 5 ? 10 : 12;
  return codec === 'jpeg' ? Math.min(8, fps) : fps;
}
function receiverDelta(start, end, ids) {
  check(start?.id === end?.id && start?.diagnostics, `Receiver ${end?.id || 'unknown'} changed identity or has no starting snapshot during measurement`);
  const durationSeconds = (end.at - start.at) / 1000;
  check(Number.isFinite(durationSeconds) && durationSeconds > 0, `Receiver ${end.id} snapshot clock did not advance during measurement`);
  const before = origins(start), after = origins(end);
  const perOrigin = ids.filter(id => id !== end.id).map(peerId => {
    const a = before.get(peerId), b = after.get(peerId);
    return { peerId, audioReceived: (b?.audio?.received || 0) - (a?.audio?.received || 0), audioCompleted: (b?.audio?.completed || 0) - (a?.audio?.completed || 0),
      realCompletedAudioBuffersPerSecond: ((b?.audio?.completed || 0) - (a?.audio?.completed || 0)) / durationSeconds,
      concealedAudio: (b?.audio?.concealed || 0) - (a?.audio?.concealed || 0), completedConcealedAudio: (b?.audio?.completedConcealed || 0) - (a?.audio?.completedConcealed || 0),
      decodedFrames: (b?.video?.decoded || 0) - (a?.video?.decoded || 0), renderedFrames: (b?.rendered?.frames || 0) - (a?.rendered?.frames || 0),
      decodedFPS: ((b?.video?.decoded || 0) - (a?.video?.decoded || 0)) / durationSeconds,
      renderedFPS: ((b?.rendered?.frames || 0) - (a?.rendered?.frames || 0)) / durationSeconds,
      targetFPS: nominalVideoFPS(ids.length, b?.video?.codec), targetFPSBasis: 'Nominal room budget before pressure adaptation; report only',
      lastAudioReceivedAt: b?.audio?.lastReceivedAt ?? null, lastAudioCompletedAt: b?.audio?.lastCompletedAt ?? null, lastRenderedAt: b?.rendered?.lastAt ?? null,
      queuedAudioPackets: b?.audio?.queuedPackets ?? null, playingSources: b?.audio?.playingSources ?? null, queuedVideoFrames: b?.video?.reorderFrames ?? null,
      skippedAudio: (b?.audio?.skipped || 0) - (a?.audio?.skipped || 0), underruns: (b?.audio?.underruns || 0) - (a?.audio?.underruns || 0) };
  });
  return { id: end.id, name: end.name, source: end.source, renderEvidence: end.renderEvidence, durationSeconds, perOrigin,
    allOriginsProgressed: perOrigin.length === ids.length - 1 && perOrigin.every(value => value.audioReceived > 0 && value.audioCompleted > 0 && value.decodedFrames > 0 && value.renderedFrames > 0),
    minRenderedFPS: Math.min(...perOrigin.map(value => value.renderedFPS)),
    minRealCompletedAudioBuffersPerSecond: Math.min(...perOrigin.map(value => value.realCompletedAudioBuffersPerSecond)),
    meanAppSendBitsPerSecond: (end.diagnostics.stats.sentBytes - start.diagnostics.stats.sentBytes) * 8 / durationSeconds,
    meanAppReceiveBitsPerSecond: (end.diagnostics.stats.receivedBytes - start.diagnostics.stats.receivedBytes) * 8 / durationSeconds,
    forwarded: end.diagnostics.stats.forwarded - start.diagnostics.stats.forwarded,
    dropped: end.diagnostics.stats.dropped - start.diagnostics.stats.dropped,
    latestTransport: end.network, meshErrors: end.errors };
}
async function measure(label, activeBots, seconds, requireForwarding = true) {
  const start = await waitReady(activeBots, label), samples = [start], began = performance.now();
  console.log('SWARM_MEASURING', JSON.stringify({ label, seconds, participants: activeBots.length + 2 }));
  while (!stopping && performance.now() - began < seconds * 1000) {
    await delay(Math.min(2000, seconds * 1000 - (performance.now() - began)));
    if (stopping) throw new Error('Operator stopped the test');
    const sample = await collect(activeBots); samples.push(sample); record({ event: 'sample', label, sample });
  }
  const end = samples.at(-1), elapsed = (performance.now() - began) / 1000, ids = expectedIds(activeBots);
  const receivers = end.own.map(value => receiverDelta(start.own.find(item => item.id === value.id) || {}, value, ids));
  check(start.seed && end.seed, 'Seed observations missing during measurement');
  receivers.push(receiverDelta(start.seed, end.seed, ids));
  const checks = { allOriginsProgressed: receivers.every(value => value.allOriginsProgressed),
    realAudioRate: receivers.every(receiver => receiver.perOrigin.every(value => value.realCompletedAudioBuffersPerSecond >= 18)),
    videoRate: receivers.every(receiver => receiver.perOrigin.every(value => value.decodedFPS >= 4 && value.renderedFPS >= 4)),
    freshAtEnd: [...end.own, end.seed].every(value => !readiness(value, ids)),
    boundedDegree: samples.every(sample => sample.own.every(value => value.diagnostics.links.length <= 4 && value.diagnostics.stats.channels <= 4)),
    forwardingObserved: !requireForwarding || receivers.every(value => value.forwarded > 0),
    boundedQueues: samples.every(sample => sample.own.every(value => (value.diagnostics.media.audio || []).every(peer => peer.queuedPackets <= 12) && (value.diagnostics.media.video || []).every(peer => peer.reorderFrames <= 12))),
    noUncaughtPageErrors: pageErrors.length === 0, headMediaRelayFalse: (await health()).mediaRelay === false };
  const result = { label, at: Date.now(), elapsedSeconds: elapsed, participants: ids.length,
    receiverCoverage: { ownedSynthetic: activeBots.length, existingSeed: 1, human: 0, totalInstrumented: receivers.length, totalRoomParticipants: ids.length },
    checks, passed: Object.values(checks).every(Boolean), receivers, cpu: cpuDeltas(start.cpu, end.cpu), samples: samples.length };
  record({ event: 'measurement', result }); console.log('SWARM_RESULT', JSON.stringify(result));
  return result;
}
async function recovery() {
  const bot = bots.at(-1), oldId = bot.id;
  await bot.page.evaluate(() => window.__swarm.stop()); bot.active = false;
  record({ event: 'recovery-leave', oldId });
  const survivors = bots.filter(value => value.active);
  proof.recovery.leave = await measure('one-bot-left', survivors, 5);
  check(proof.recovery.leave.passed, 'Remaining participants lost media after a bot left');
  const joined = await installSyntheticPeer(bot.page, { name: bot.name, room }); bot.id = joined.id; bot.active = true;
  check(bot.id !== oldId, 'Rejoin did not create a new membership identity');
  proof.recovery.rejoin = await measure('bot-rejoined', bots, 5);
  check(proof.recovery.rejoin.passed, 'Media did not recover after rejoin');
  const ownedIds = bots.slice(1).map(value => value.id);
  const broken = await bots[0].page.evaluate(ids => {
    const mesh = window.__swarm.mesh, record = [...mesh.links.values()].find(value => ids.includes(value.id) && value.channel?.readyState === 'open');
    if (!record) throw new Error('No owned bot-to-bot edge is available to break');
    const value = { from: mesh.id, to: record.id, epoch: mesh.epoch };
    record.channel.close(); record.pc.close(); return value;
  }, ownedIds);
  record({ event: 'recovery-break-link', broken });
  await bots[0].page.waitForFunction(epoch => window.__swarm.mesh.epoch > epoch && window.__swarm.mesh.stats.channels > 0, broken.epoch, { timeout: 30000 });
  proof.recovery.brokenEdge = broken;
  proof.recovery.linkRepair = await measure('one-neighbor-link-broken', bots, 5);
  check(proof.recovery.linkRepair.passed, 'Media did not recover after one assigned edge failed');
}
async function stage(participants) {
  check(participants === 3 || participants === 10, 'Supported stage sizes are three and ten');
  check(!proof.stages.some(value => value.participants === participants), 'Stage already completed');
  if (participants === 10) check(proof.stages.some(value => value.participants === 3 && value.passed), 'Complete the three-participant stage before requesting ten');
  proof.status = `running-${participants}`; await save();
  await launchBrowsers(Math.min(3, participants - 2));
  while (bots.length < participants - 2 && !stopping) await addBot(bots.length);
  check(!stopping, 'Operator stopped the test');
  const result = await measure(`participants-${participants}`, bots, participants === 3 ? 20 : 30);
  proof.stages.push(result); await save(); check(result.passed, `Stage ${participants} failed its media/network gates`);
  if (participants === 3) { proof.status = 'waiting-for-ten'; await save(); console.log('SWARM_WAITING_FOR_TEN', JSON.stringify({ controlPath })); }
  else { await recovery(); proof.status = 'passed'; proof.completed = new Date().toISOString(); stopping = true; }
}
async function cleanup() {
  clearInterval(controlTimer); clearTimeout(maxTimer);
  await Promise.allSettled(bots.map(async bot => { await bot.page.evaluate(() => window.__swarm?.stop()).catch(() => {}); await bot.context.close(); }));
  await Promise.allSettled(browsers.map(value => value.browser.close()));
  proof.cleanup = { at: Date.now(), ownedContextsClosed: bots.length, ownedBrowsersClosed: browsers.length, humanAndSeedWereNotControlled: true };
  await save(); record({ event: 'finished', status: proof.status }); await new Promise(resolveDone => log.end(resolveDone));
}
process.once('SIGINT', () => { stopping = true; proof.status = 'stopped'; });
process.once('SIGTERM', () => { stopping = true; proof.status = 'stopped'; });
await save();
try {
  proof.headPreflight = await health();
  const config = await fetch(new URL('/api/config', endpoint), { signal: AbortSignal.timeout(5000) }).then(value => value.json());
  check(config.protocolVersion === 2 && config.maxPeers >= 10, 'Head does not support the required protocol/room capacity');
  proof.headAudit = { enabled: config.auditEnabled === true, advertisedFields: Array.isArray(config.auditFields) ? config.auditFields : [],
    scope: 'Head aggregate human counters may supplement observation; this harness does not measure the human receiver per origin.' };
  maxTimer = setTimeout(() => { proof.status = 'timed-out'; proof.failure = 'Harness runtime limit reached'; stopping = true; process.exitCode = 1; }, Number(process.env.KINGRT_SWARM_MAX_MS || 600000));
  controlTimer = setInterval(async () => {
    if (reading || stopping) return; reading = true;
    try {
      const data = await readFile(controlPath, 'utf8');
      for (const line of data.slice(consumed).split('\n').slice(0, -1)) {
        consumed += line.length + 1; if (!line) continue;
        const command = JSON.parse(line); record({ event: 'control', command });
        if (command.action === 'stop') { stopping = true; proof.status = 'stopped'; }
        else commands.push(command);
      }
    } catch (error) { record({ event: 'control-error', name: error.name, message: error.message.slice(0, 300) }); }
    finally { reading = false; }
  }, 500);
  console.log('SWARM_READY', JSON.stringify({ url: endpoint.href, baselineIds, controlPath, directory, proofPath, stages: [3, 10], noPeersAddedUntilControl: true }));
  while (!stopping) {
    const command = commands.shift();
    if (!command) { await delay(250); continue; }
    if (command.action === 'stage') await stage(command.participants);
    else throw new Error(`Unknown control action: ${command.action}`);
  }
} catch (error) {
  if (proof.status !== 'stopped' && proof.status !== 'timed-out') { proof.status = 'failed'; proof.failure = error.message; process.exitCode = 1; }
  record({ event: 'failure', message: error.message }); console.error('SWARM_FAILED', error.message);
} finally { await cleanup(); }
