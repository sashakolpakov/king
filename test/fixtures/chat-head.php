<?php
declare(strict_types=1);

require_once __DIR__ . '/../../server/php/head.php';

// Only HTTP and WebSocket I/O are substituted. No listeners or devices are needed.
final class ChatTestTransport implements KingrtHeadSocketRuntime
{
    public Closure $onRequest, $onMessage, $onClose, $onTick;
    public array $result = [], $messages = [];

    public function address(): array { return []; }
    public function run(): void {}
    public function upgrade(int $id, array $request): bool { return true; }
    public function close(int $id, int $code = 1008, string $reason = ''): void
    {
        throw new RuntimeException("Unexpected disconnect $id ($code): $reason");
    }

    public function response(int $id, int $status, array $payload): void
    {
        if ($status !== 200) throw new RuntimeException("Unexpected HTTP status $status for participant $id");
        $this->result = $payload['result'];
    }

    public function send(int $id, array $payload): bool
    {
        $type = $payload['type'];
        if ($type === 'system/error') throw new RuntimeException($payload['message'] ?? 'PHP control error');
        if (in_array($type, ['system/welcome', 'room/snapshot', 'call/gossip-topology'], true)) {
            $this->messages[$id][$type] = $payload;
        }
        return true;
    }
}

if (!extension_loaded('king')) throw new RuntimeException('Expected the sealed King extension');
$transport = new ChatTestTransport();
$head = new KingrtPhpHead($transport, []);
$request = ['remote' => '127.0.0.1:12345', 'headers' => ['host' => 'localhost', 'origin' => 'http://localhost']];
$head->request(1, $request + ['method' => 'GET', 'target' => '/api/calls/resolve/room', 'body' => '']);
$call = $transport->result['call']['id'];
for ($id = 1; $id <= 10; $id++) {
    $head->request($id, $request + [
        'method' => 'POST', 'target' => "/api/call-access/$call/session",
        'body' => json_encode(['guest_name' => "Participant $id"], JSON_THROW_ON_ERROR),
    ]);
    $session = $transport->result['session']['id'];
    $head->request($id, $request + [
        'method' => 'GET', 'target' => "/ws?room=room&call_id=$call&session=$session", 'body' => '',
    ]);
}
$normal = $transport->messages;

// Leave only a path in the head's original sorted ring. Report one currently
// assigned failed edge at a time, allowing the planner to propose new chords.
$ids = array_map('strval', range(1, 10));
sort($ids, SORT_STRING);
$keep = [];
for ($i = 1; $i < count($ids); $i++) $keep[videochat_gossipmesh_link_pair_key($ids[$i - 1], $ids[$i])] = true;
for ($attempt = 0; $attempt < 45; $attempt++) {
    foreach ($transport->messages as $id => $messages) {
        foreach ($messages['call/gossip-topology']['payload']['neighbors'] as $neighbor) {
            $peer = $neighbor['peer_id'];
            if (isset($keep[videochat_gossipmesh_link_pair_key((string) $id, $peer)])) continue;
            $head->message($id, json_encode([
                'type' => 'gossip/topology-repair/request', 'lane' => 'ops',
                'payload' => ['room_id' => 'room', 'call_id' => $call, 'peer_id' => (string) $id, 'lost_peer_id' => $peer],
            ], JSON_THROW_ON_ERROR));
            continue 3;
        }
    }
    echo json_encode([$normal, $transport->messages], JSON_THROW_ON_ERROR);
    return;
}
throw new RuntimeException('Topology repair did not converge');
