import { GossipController } from './gossip.js';

// Keep the original routing implementation. Its diagnostic event array had no
// cap; bounding that observational history avoids growth during a long call.
export class KingGossipController extends GossipController {
  logEvent(...args) {
    super.logEvent(...args);
    // Prune in batches instead of shifting 1,024 slots for every fragment event.
    if (this.events.length > 1024) this.events.splice(0, 512);
  }
}
