// Only synthetic camera and silent generated audio are captured. Remote media
// is decoded/rendered in memory and never recorded to a file.
export async function installSyntheticPeer(page, { name, room }) {
  return page.evaluate(async ({ name, room }) => {
    const { MeshClient } = await import('/src/mesh.js');
    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 192;
    const context = canvas.getContext('2d', { alpha: false });
    let frameNumber = 0;
    const draw = () => {
      const t = frameNumber++ / 12;
      context.fillStyle = '#172330'; context.fillRect(0, 0, 320, 192);
      for (let index = 0; index < 5; index++) {
        context.fillStyle = ['#96dcce', '#ae9df0', '#f3ca7f', '#dca3b8'][index % 4];
        context.fillRect((t * 29 + index * 78) % 390 - 60, 91 + index % 2 * 22, 45, 62);
      }
      context.fillStyle = '#f0f1f8'; context.font = 'bold 25px sans-serif'; context.fillText(name, 15, 37);
      context.font = '14px monospace'; context.fillText(`SILENT TEST PEER  ${t.toFixed(1)}s`, 15, 65);
    };
    draw();
    const animation = setInterval(draw, 1000 / 12);
    const generator = new AudioContext(); await generator.resume();
    const oscillator = generator.createOscillator(), silence = generator.createGain(), destination = generator.createMediaStreamDestination();
    silence.gain.value = 0;
    oscillator.connect(silence).connect(destination); oscillator.start();
    const stream = new MediaStream([...canvas.captureStream(12).getVideoTracks(), ...destination.stream.getAudioTracks()]);
    const mesh = new MeshClient(), rendered = new Map(), surfaces = new Map();
    const diagnostics = [], errors = [];
    mesh.addEventListener('frame', ({ detail: { peerId, frame } }) => {
      try {
        let surface = surfaces.get(peerId);
        if (!surface) {
          const target = document.createElement('canvas');
          target.width = 320; target.height = 192;
          surface = target.getContext('2d', { alpha: false }); surfaces.set(peerId, surface);
        }
        surface.drawImage(frame, 0, 0, 320, 192);
        mesh.markRendered(peerId);
        const previous = rendered.get(peerId) || { frames: 0 };
        rendered.set(peerId, { frames: previous.frames + 1, lastAt: Date.now() });
      } finally { frame.close(); }
    });
    mesh.addEventListener('peers', ({ detail }) => {
      const ids = new Set(detail.map(peer => peer.id));
      for (const id of surfaces.keys()) if (!ids.has(id)) { surfaces.delete(id); rendered.delete(id); }
    });
    mesh.addEventListener('error', ({ detail }) => {
      errors.push({ at: Date.now(), message: String(detail.message || '').slice(0, 300) });
      if (errors.length > 100) errors.shift();
    });
    mesh.addEventListener('diagnostic', ({ detail }) => {
      diagnostics.push(detail); if (diagnostics.length > 100) diagnostics.shift();
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return; stopped = true;
      clearInterval(animation); await mesh.leave(); stream.getTracks().forEach(track => track.stop());
      oscillator.stop(); silence.disconnect(); await generator.close(); surfaces.clear(); rendered.clear();
    };
    window.__swarm = { mesh, stop, snapshot: async () => ({
      at: Date.now(), id: mesh.id, room: mesh.room, name, diagnostics: mesh.diagnostics(), network: await mesh.getTransportStats(),
      rendered: [...rendered].map(([peerId, value]) => ({ peerId, ...value })),
      errors: errors.slice(), recentDiagnostics: diagnostics.slice(-25),
    }) };
    try {
      await mesh.join({ url: location.href, room, name, stream });
      return { id: mesh.id, peers: [...mesh.peers.values()].map(peer => ({ id: peer.id, name: peer.name })) };
    } catch (error) { await stop(); throw error; }
  }, { name, room });
}
