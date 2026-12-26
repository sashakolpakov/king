<?php

declare(strict_types=1);

require_once __DIR__ . '/upstream/support/auth_rbac.php';
require_once __DIR__ . '/upstream/domain/realtime/realtime_presence.php';
require_once __DIR__ . '/upstream/domain/realtime/realtime_signaling.php';
require_once __DIR__ . '/upstream/domain/realtime/realtime_gossipmesh.php';
require_once __DIR__ . '/topology.php';
require_once __DIR__ . '/runtime.php';
require_once __DIR__ . '/native-runtime.php';

/** Minimal call head: upstream PHP control functions, no media/chat data plane. */
final class KingrtPhpHead
{
    private array $presence;
    private array $calls = [];
    private array $rooms = [];
    private array $roomEpochs = [];
    private array $sessions = [];
    private array $members = [];
    private array $rates = [];
    private int $nextUser = 1;
    private string $sessionKey;
    private Closure $sender;

    public function __construct(private KingrtHeadSocketRuntime $runtime, private array $options)
    {
        if (!function_exists('sodium_crypto_secretbox')) throw new RuntimeException('PHP sodium is required for encrypted head sessions');
        $this->sessionKey = random_bytes(SODIUM_CRYPTO_SECRETBOX_KEYBYTES);
        $this->presence = videochat_presence_state_init();
        $this->sender = fn(mixed $socket, array $payload): bool => is_int($socket) && $this->runtime->send($socket, $payload);
        $runtime->onRequest = $this->request(...);
        $runtime->onMessage = $this->message(...);
        $runtime->onClose = $this->detach(...);
        $runtime->onTick = $this->tick(...);
    }

    private function event(string $event, array $metadata = []): void
    {
        // Never pass signaling bodies, keys, tokens, names or media to this log.
        if (!($this->options['audit'] ?? false)) return;
        fwrite(STDOUT, json_encode(['event' => 'audit', 'record' => ['event' => $event, 'timestamp' => (int) (microtime(true) * 1000), ...$metadata]], JSON_UNESCAPED_SLASHES) . "\n");
    }

    private static function only(array $value, array $keys): bool
    {
        return array_diff(array_keys($value), $keys) === [];
    }

    private static function uuid(): string
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 15) | 64); $bytes[8] = chr((ord($bytes[8]) & 63) | 128);
        $hex = bin2hex($bytes);
        return substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-' . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20);
    }

    private function reply(int $id, int $status, array $result): void
    {
        $this->runtime->response($id, $status, ['status' => 'ok', 'result' => $result, 'time' => gmdate('c')]);
    }

    private function fail(int $id, string $code, string $message, ?int $status = null): void
    {
        if ($status !== null) $this->runtime->response($id, $status, videochat_error_envelope($code, $message));
        else videochat_presence_send_frame($id, videochat_realtime_error_frame($code, $message), $this->sender);
    }

    private function requestOrigin(array $request): ?string
    {
        $headers = $request['headers'];
        $host = strtolower($headers['host'] ?? '');
        if ($host === '' || strlen($host) > 255 || !preg_match('/^[a-z0-9.\[\]:-]+$/D', $host)) return null;
        $scheme = ($this->options['trustProxy'] ?? false) && ($headers['x-forwarded-proto'] ?? '') === 'https' ? 'https' : 'http';
        $expected = $scheme . '://' . $host;
        $origin = $headers['origin'] ?? $expected;
        if (!is_string($origin) || strlen($origin) > 300 || strtolower($origin) !== $expected) return null;
        return $expected;
    }

    private function rate(string $key, int $limit, int $windowSeconds = 10): bool
    {
        $now = time();
        if (!isset($this->rates[$key]) && count($this->rates) >= 1024) return false;
        $entry = $this->rates[$key] ?? ['start' => $now, 'count' => 0];
        if ($now - $entry['start'] >= $windowSeconds) $entry = ['start' => $now, 'count' => 0];
        $entry['count']++;
        $this->rates[$key] = $entry;
        return $entry['count'] <= $limit;
    }

    private function callForRoom(string $room, bool $create = true): ?array
    {
        foreach ($this->calls as $call) if ($call['room_id'] === $room) return $call;
        if (!$create || count($this->calls) >= ($this->options['maxRooms'] ?? 100)) return null;
        $call = ['id' => self::uuid(), 'room_id' => $room, 'title' => $room, 'status' => 'active', 'max_participants' => $this->options['maxPeers'] ?? 10];
        $this->calls[$call['id']] = $call;
        return $call;
    }

    private function mintSession(array $call, string $name, string $origin): array
    {
        if (count($this->sessions) >= 2000) throw new OverflowException('Session capacity reached');
        $id = bin2hex(random_bytes(16));
        $user = ['id' => $this->nextUser++, 'display_name' => $name, 'role' => 'user'];
        $expires = time() + ($this->options['sessionTtlSeconds'] ?? 21600);
        $claims = ['sid' => $id, 'user_id' => $user['id'], 'room_id' => $call['room_id'], 'call_id' => $call['id'], 'origin' => $origin, 'expires' => $expires];
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        $token = rtrim(strtr(base64_encode($nonce . sodium_crypto_secretbox(json_encode($claims, JSON_THROW_ON_ERROR), $nonce, $this->sessionKey)), '+/', '-_'), '=');
        $this->sessions[$id] = [...$claims, 'user' => $user, 'active' => null];
        return ['id' => $token, 'token' => $token, 'expires_at' => gmdate('c', $expires)];
    }

    private function session(string $token, string $origin): ?array
    {
        if (strlen($token) < 80 || strlen($token) > 2048 || !preg_match('/^[A-Za-z0-9_-]+$/D', $token)) return null;
        $bytes = base64_decode(strtr($token, '-_', '+/'), true);
        if ($bytes === false || strlen($bytes) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES + SODIUM_CRYPTO_SECRETBOX_MACBYTES) return null;
        $json = sodium_crypto_secretbox_open(substr($bytes, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), substr($bytes, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), $this->sessionKey);
        if ($json === false) return null;
        try { $claims = json_decode($json, true, 16, JSON_THROW_ON_ERROR); } catch (JsonException) { return null; }
        if (!is_array($claims) || !isset($this->sessions[$claims['sid'] ?? ''])) return null;
        $session = $this->sessions[$claims['sid']];
        if ($claims['origin'] !== $origin || $claims['expires'] <= time() || array_diff_assoc($claims, array_intersect_key($session, $claims)) !== []) return null;
        return $session;
    }

    public function request(int $id, array $request): void
    {
        $parts = parse_url($request['target']);
        if ($parts === false || !isset($parts['path']) || isset($parts['scheme']) || isset($parts['host'])) { $this->fail($id, 'invalid_request', 'Expected a relative HTTP request target', 400); return; }
        $path = $parts['path'];
        if ($path === '/health' && $request['method'] === 'GET') {
            $this->runtime->response($id, 200, ['status' => 'ok', 'runtime' => 'php', 'socketRuntime' => $this->options['socketRuntime'], 'kingExtensionUsed' => $this->runtime instanceof KingrtNativeSocketRuntime, 'controlContract' => VIDEOCHAT_GOSSIPMESH_CONTRACT, 'rooms' => count($this->presence['rooms']), 'participants' => count($this->members), 'mediaRelay' => false, 'chatRelay' => false]); return;
        }
        $origin = $this->requestOrigin($request);
        if ($origin === null) { $this->fail($id, 'origin_forbidden', 'The request origin must match this host', 403); return; }
        $ip = preg_replace('/:\d+$/', '', $request['remote']);
        if (!$this->rate('http:' . $ip, 120)) { $this->fail($id, 'rate_limit', 'Too many control requests', 429); return; }
        parse_str($parts['query'] ?? '', $query);
        if ($path === '/ws' || $path === '/internal/ws-admission') {
            $token = $query['session'] ?? '';
            $session = is_string($token) ? $this->session($token, $origin) : null;
            if ($session === null) { $this->fail($id, 'invalid_session', 'A valid scoped session is required', 401); return; }
            if (($query['room'] ?? '') !== $session['room_id'] || ($query['call_id'] ?? '') !== $session['call_id']) { $this->fail($id, 'session_scope_mismatch', 'The session does not belong to this room and call', 403); return; }
            if ($session['active'] !== null) { $this->fail($id, 'session_in_use', 'This session is already connected', 409); return; }
            if (count($this->presence['rooms'][$session['room_id']] ?? []) >= ($this->options['maxPeers'] ?? 10)) { $this->fail($id, 'room_full', 'This call already has ten participants', 409); return; }
            if ($path === '/internal/ws-admission') { $this->reply($id, 200, ['state' => 'admission_checked']); return; }
            if (!$this->runtime->upgrade($id, $request)) { $this->fail($id, 'invalid_websocket', 'Invalid WebSocket handshake', 400); return; }
            $this->admit($id, $session); return;
        }
        if ($path === '/api/config' && $request['method'] === 'GET') {
            $this->runtime->response($id, 200, ['protocol' => 'king-video-chat-v1', 'headRuntime' => 'php', 'maxPeers' => $this->options['maxPeers'] ?? 10, 'controlContract' => VIDEOCHAT_GOSSIPMESH_CONTRACT, 'dataEnvelopeContract' => VIDEOCHAT_GOSSIPMESH_DATA_ENVELOPE_CONTRACT, 'dataCodec' => 'iibin', 'iceServers' => $this->options['iceServers'] ?? [], 'mediaRelay' => false, 'chatRelay' => false]); return;
        }
        if (preg_match('#^/api/calls/resolve/([A-Za-z0-9._-]{1,120})$#D', $path, $match) && $request['method'] === 'GET') {
            $room = videochat_presence_normalize_room_id($match[1], '');
            $call = $this->calls[$match[1]] ?? $this->callForRoom($room);
            if ($call === null) { $this->fail($id, 'room_capacity', 'The head has reached its call capacity', 503); return; }
            $this->reply($id, 200, ['state' => 'resolved', 'resolved_as' => 'call_id', 'call' => $call, 'access_link' => ['id' => $call['id'], 'call_id' => $call['id']], 'join_path' => '/join/' . $call['id']]); return;
        }
        if (preg_match('#^/api/call-access/([a-fA-F0-9-]{36})/(session|join)$#D', $path, $match)) {
            $call = $this->calls[strtolower($match[1])] ?? null;
            if ($call === null) { $this->fail($id, 'call_access_not_found', 'This call access link does not exist', 404); return; }
            if ($match[2] === 'join' && $request['method'] === 'GET') { $this->reply($id, 200, ['state' => 'join_ready', 'call' => $call, 'access_link' => ['id' => $call['id'], 'call_id' => $call['id']], 'join_path' => '/join/' . $call['id']]); return; }
            if ($match[2] !== 'session' || $request['method'] !== 'POST') { $this->fail($id, 'method_not_allowed', 'Use POST to start a call access session', 405); return; }
            if (!$this->rate('session:' . $ip, 40, 60)) { $this->fail($id, 'rate_limit', 'Too many session requests', 429); return; }
            try { $body = json_decode($request['body'], true, 8, JSON_THROW_ON_ERROR); } catch (JsonException) { $body = null; }
            $name = is_array($body) ? ($body['guest_name'] ?? '') : '';
            if (!is_array($body) || !self::only($body, ['guest_name']) || !is_string($name) || trim($name) === '' || strlen($name) > 160 || preg_match('/[\x00-\x1f\x7f]/', $name)) { $this->fail($id, 'invalid_guest_name', 'Provide a guest name of at most 160 UTF-8 bytes', 400); return; }
            if (count($this->presence['rooms'][$call['room_id']] ?? []) >= ($this->options['maxPeers'] ?? 10)) { $this->fail($id, 'room_full', 'This call already has ten participants', 409); return; }
            try { $session = $this->mintSession($call, trim($name), $origin); } catch (OverflowException) { $this->fail($id, 'session_capacity', 'Session capacity reached', 503); return; }
            $claims = $this->session($session['id'], $origin);
            $this->reply($id, 200, ['state' => 'session_started', 'session' => $session, 'user' => $claims['user'], 'access_link' => ['id' => $call['id'], 'call_id' => $call['id']], 'link_kind' => 'guest', 'call' => $call, 'join_path' => '/join/' . $call['id']]); return;
        }
        // Every non-bootstrap control operation requires its original bearer session.
        $authorization = $request['headers']['authorization'] ?? '';
        $session = str_starts_with($authorization, 'Bearer ') ? $this->session(substr($authorization, 7), $origin) : null;
        if ($session === null) { $this->fail($id, 'invalid_session', 'A valid bearer session is required', 401); return; }
        if ($path === '/api/auth/session' && $request['method'] === 'GET') { $this->reply($id, 200, ['session' => ['expires_at' => gmdate('c', $session['expires'])], 'user' => $session['user']]); return; }
        if (preg_match('#^/api/calls/([a-f0-9-]{36})$#D', $path, $match) && $request['method'] === 'GET' && $match[1] === $session['call_id']) { $this->reply($id, 200, ['call' => $this->calls[$match[1]]]); return; }
        $this->fail($id, 'unsupported_control_route', 'This head provides call membership, signaling and topology only', 404);
    }

    private function admit(int $id, array $session): void
    {
        $connectionId = 'ws_' . bin2hex(random_bytes(12));
        $member = videochat_presence_connection_descriptor($session['user'], $session['sid'], $connectionId, $id, $session['room_id']);
        $member['active_call_id'] = $session['call_id'];
        $this->members[$id] = $member;
        $this->sessions[$session['sid']]['active'] = $id;
        videochat_presence_send_frame($id, ['type' => 'system/welcome', 'message' => 'KingRT PHP control-plane connected', 'connection_id' => $connectionId, 'active_room_id' => $session['room_id'], 'call_context' => ['requested_call_id' => $session['call_id'], 'call_id' => $session['call_id'], 'call_role' => 'participant', 'invite_state' => 'allowed', 'can_moderate' => false], 'auth' => ['user' => $session['user']], 'channels' => ['presence' => ['snapshot' => 'room/snapshot', 'joined' => 'room/joined', 'left' => 'room/left'], 'signaling' => ['offer' => 'call/offer', 'answer' => 'call/answer', 'ice' => 'call/ice', 'hangup' => 'call/hangup', 'ack' => 'call/ack']], 'runtime' => ['head' => 'php', 'socket_adapter' => $this->runtime instanceof KingrtNativeSocketRuntime ? 'king_native' : 'php_streams', 'king_extension' => extension_loaded('king'), 'king_extension_used' => $this->runtime instanceof KingrtNativeSocketRuntime, 'control_contract' => VIDEOCHAT_GOSSIPMESH_CONTRACT, 'data_contract' => VIDEOCHAT_GOSSIPMESH_DATA_ENVELOPE_CONTRACT, 'codec_id' => 'iibin', 'generation_required' => true, 'ice_servers' => $this->options['iceServers'] ?? [], 'media_relay' => false, 'chat_relay' => false], 'iceServers' => $this->options['iceServers'] ?? [], 'time' => gmdate('c')], $this->sender);
        videochat_presence_join_room($this->presence, $member, $session['room_id'], $this->sender);
        $this->event('join', ['room' => $session['room_id'], 'id' => (string) $session['user']['id']]);
        $this->broadcast($session['room_id'], 'joined');
    }

    private function broadcast(string $room, string $reason): void
    {
        $participants = videochat_presence_room_participants($this->presence, $room);
        if ($participants === []) { unset($this->rooms[$room]); return; }
        $call = $this->callForRoom($room, false);
        $state = $this->rooms[$room] ?? ['epoch' => 0, 'failed' => [], 'links' => []];
        $avoid = array_fill_keys(array_keys($state['failed']), true);
        // Execute the original PHP member normalization/planner and envelope builders.
        $plan = videochat_gossipmesh_plan_topology($call['id'], $room, videochat_gossipmesh_members_from_room_participants($participants), ['avoid_pairs' => $avoid]);
        $plan['topology'] = kingrt_head_topology(array_column($plan['members'], 'id'), $avoid);
        $plan['ttl'] = kingrt_head_ttl($plan['topology'], $this->options['maxPeers'] ?? 10);
        $links = [];
        foreach ($plan['topology'] as $peer => $neighbors) foreach ($neighbors as $other) {
            $edge = videochat_gossipmesh_link_pair_key((string) $peer, (string) $other);
            $links[$edge] = $state['links'][$edge] ?? bin2hex(random_bytes(16));
        }
        $state['links'] = $links; $state['graph'] = $plan['topology'];
        $state['epoch'] = ($this->roomEpochs[$room] ?? 0) + 1;
        $this->roomEpochs[$room] = $state['epoch'];
        $this->rooms[$room] = $state;
        foreach ($this->members as $id => $member) if ($member['room_id'] === $room) {
            videochat_presence_send_room_snapshot($this->presence, $member, $reason, $this->sender);
            $payload = videochat_gossipmesh_call_topology_payload($plan, (string) $member['user_id'], $reason, $state['epoch']);
            foreach ($payload['payload']['neighbors'] as &$neighbor) $neighbor['link_generation'] = $links[videochat_gossipmesh_link_pair_key((string) $member['user_id'], $neighbor['peer_id'])];
            unset($neighbor);
            $payload['payload']['ttl'] = $plan['ttl'];
            $payload['payload']['forward_count'] = 4;
            $payload['payload']['connected'] = $this->connected($plan['topology']);
            videochat_presence_send_frame($id, $payload, $this->sender);
        }
        $this->event('topology', ['room' => $room, 'epoch' => $state['epoch'], 'adjacency' => $state['graph']]);
    }

    private function connected(array $graph): bool
    {
        if ($graph === []) return true;
        $queue = [(string) array_key_first($graph)]; $seen = [];
        for ($index = 0; $index < count($queue); $index++) { $peer = $queue[$index]; if (isset($seen[$peer])) continue; $seen[$peer] = true; foreach ($graph[$peer] as $other) $queue[] = $other; }
        return count($seen) === count($graph);
    }

    public function message(int $id, string $frame): void
    {
        if (!isset($this->members[$id])) { $this->runtime->close($id); return; }
        if (!$this->rate('ws:' . $id, 300)) { $this->fail($id, 'rate_limit', 'Too many control messages'); $this->runtime->close($id); return; }
        try { $message = json_decode($frame, true, 20, JSON_THROW_ON_ERROR); } catch (JsonException) { $this->fail($id, 'invalid_json', 'Expected a JSON control object'); return; }
        if (!is_array($message) || array_is_list($message) || !is_string($message['type'] ?? null)) { $this->fail($id, 'invalid_message', 'Expected a control message type'); return; }
        $member = $this->members[$id]; $type = $message['type']; $room = $member['room_id'];
        if ($type === 'ping' && self::only($message, ['type'])) { $this->runtime->send($id, ['type' => 'system/pong', 'time' => gmdate('c')]); return; }
        if (in_array($type, ['room/snapshot', 'room/snapshot/request'], true) && self::only($message, ['type'])) { videochat_presence_send_room_snapshot($this->presence, $member, 'requested', $this->sender); return; }
        if ($type === 'room/join' && self::only($message, ['type', 'room_id'])) {
            if (!is_string($message['room_id'] ?? null) || $message['room_id'] !== $room) { $this->fail($id, 'session_scope_mismatch', 'A scoped session cannot change rooms'); return; }
            $command = videochat_presence_decode_client_frame($frame);
            if (!$command['ok']) { $this->fail($id, 'invalid_room_id', 'Invalid room identifier'); return; }
            videochat_presence_join_room($this->presence, $member, $room, $this->sender);
            $this->broadcast($room, 'resync'); return;
        }
        if ($type === 'room/leave' && self::only($message, ['type'])) { $this->detach($id); $this->runtime->close($id, 1000, 'Left call'); return; }
        if ($type === VIDEOCHAT_GOSSIPMESH_TOPOLOGY_REPAIR_TYPE) {
            $repair = $message['payload'] ?? null;
            if (!is_array($repair) || array_is_list($repair)) { $this->fail($id, 'gossip_topology_repair_failed', 'Expected a topology repair object'); return; }
            foreach (['kind', 'room_id', 'call_id', 'peer_id', 'lost_peer_id', 'lost_neighbor_peer_id', 'reason', 'data_lane_mode', 'diagnostics_label'] as $field) if (array_key_exists($field, $repair) && (!is_string($repair[$field]) || strlen($repair[$field]) > ($field === 'reason' ? 160 : 128))) { $this->fail($id, 'gossip_topology_repair_failed', 'Invalid topology repair field'); return; }
            if (isset($repair['link_health'])) {
                if (!is_array($repair['link_health']) || !self::only($repair['link_health'], ['state', 'transport', 'data_lane_mode', 'failure_stage', 'consecutive_failures', 'retry_count', 'rtt_ms', 'jitter_ms', 'loss_percent'])) { $this->fail($id, 'gossip_topology_repair_failed', 'Invalid link health'); return; }
                foreach ($repair['link_health'] as $field => $value) if ((!is_string($value) && !is_int($value) && !is_float($value)) || (is_string($value) && strlen($value) > 80) || (is_float($value) && !is_finite($value))) { $this->fail($id, 'gossip_topology_repair_failed', 'Invalid link health field'); return; }
            }
            $command = videochat_gossipmesh_decode_topology_repair_request($frame);
            if (!($command['ok'] ?? false) || !self::only($message, ['type', 'lane', 'payload']) || !is_array($message['payload']) || !self::only($message['payload'], ['kind', 'room_id', 'call_id', 'peer_id', 'lost_peer_id', 'lost_neighbor_peer_id', 'reason', 'data_lane_mode', 'diagnostics_label', 'link_health']) || $command['room_id'] !== $room || $command['call_id'] !== $member['active_call_id'] || $command['peer_id'] !== (string) $member['user_id']) { $this->fail($id, 'gossip_topology_repair_failed', 'Invalid or mismatched topology repair context'); return; }
            $edge = videochat_gossipmesh_link_pair_key($command['peer_id'], $command['lost_peer_id']);
            if (isset($this->rooms[$room]['failed'][$edge])) return;
            if (!isset($this->rooms[$room]['links'][$edge])) { $this->fail($id, 'not_neighbor', 'Repair requires an assigned neighbor'); return; }
            // Execute original health normalization; storage remains bounded in this head.
            videochat_gossipmesh_sanitize_topology_health_observation($command);
            // Keep failed pairs excluded long enough for other candidate links
            // to finish their bounded connection attempts before retrying.
            $this->rooms[$room]['failed'][$edge] = microtime(true) * 1000 + ($this->options['repairCooldownMs'] ?? 60000);
            $this->event('repair', ['room' => $room, 'id' => (string) $member['user_id'], 'peer' => $command['lost_peer_id']]);
            $this->broadcast($room, $command['reason'] ?: 'topology_repair'); return;
        }
        if (!in_array($type, ['call/offer', 'call/answer', 'call/ice', 'call/hangup'], true)) { $this->fail($id, 'unsupported_message', 'The head accepts connection signaling and topology control only; media, chat and security keys use peer links'); return; }
        $command = videochat_signaling_decode_client_frame($frame);
        $payload = $message['payload'] ?? null;
        if (!($command['ok'] ?? false) || !self::only($message, ['type', 'target_user_id', 'targetUserId', 'payload']) || !is_array($payload) || !self::only($payload, ['kind', 'runtime_path', 'room_id', 'sdp', 'candidate', 'link_generation', 'reason'])) { $this->fail($id, 'invalid_signal', 'Invalid connection signaling envelope'); return; }
        $target = (string) $command['target_user_id'];
        $edge = videochat_gossipmesh_link_pair_key((string) $member['user_id'], $target);
        if (!isset($this->rooms[$room]['links'][$edge])) { $this->fail($id, 'not_neighbor', 'Signaling requires an assigned neighbor'); return; }
        if (!is_string($payload['link_generation'] ?? null) || $payload['link_generation'] !== $this->rooms[$room]['links'][$edge]) { $this->fail($id, 'stale_signal', 'This connection generation is no longer assigned'); return; }
        if ((isset($payload['room_id']) && $payload['room_id'] !== $room) || !is_string($payload['kind'] ?? '') || strlen($payload['kind'] ?? '') > 80 || !is_string($payload['runtime_path'] ?? '') || strlen($payload['runtime_path'] ?? '') > 80 || (array_key_exists('reason', $payload) && (!is_string($payload['reason']) || strlen($payload['reason']) > 160))) { $this->fail($id, 'invalid_signal', 'Invalid signaling context'); return; }
        if (in_array($type, ['call/offer', 'call/answer'], true)) {
            $sdp = $payload['sdp'] ?? null;
            if (!is_array($sdp) || !self::only($sdp, ['type', 'sdp']) || ($sdp['type'] ?? '') !== substr($type, 5) || !is_string($sdp['sdp'] ?? null) || strlen($sdp['sdp']) > 61440 || array_key_exists('candidate', $payload)) { $this->fail($id, 'invalid_signal', 'Invalid SDP description'); return; }
        } elseif ($type === 'call/ice') {
            $candidate = $payload['candidate'] ?? null;
            if (!array_key_exists('candidate', $payload) || array_key_exists('sdp', $payload) || ($candidate !== null && (!is_array($candidate) || !self::only($candidate, ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment']) || !is_string($candidate['candidate'] ?? null) || strlen($candidate['candidate']) > 2048 || (isset($candidate['sdpMid']) && (!is_string($candidate['sdpMid']) || strlen($candidate['sdpMid']) > 256)) || (isset($candidate['usernameFragment']) && (!is_string($candidate['usernameFragment']) || strlen($candidate['usernameFragment']) > 256)) || (isset($candidate['sdpMLineIndex']) && (!is_int($candidate['sdpMLineIndex']) || $candidate['sdpMLineIndex'] < 0 || $candidate['sdpMLineIndex'] > 255))))) { $this->fail($id, 'invalid_signal', 'Invalid ICE candidate'); return; }
        } elseif (isset($payload['sdp']) || array_key_exists('candidate', $payload) || (isset($payload['reason']) && (!is_string($payload['reason']) || strlen($payload['reason']) > 160))) { $this->fail($id, 'invalid_signal', 'Invalid hangup'); return; }
        $result = videochat_signaling_publish($this->presence, $member, $command, $this->sender);
        if (!$result['ok']) { $this->fail($id, 'signaling_publish_failed', 'Could not deliver connection signaling'); return; }
        $signal = $result['event']['signal'];
        $this->runtime->send($id, ['type' => 'call/ack', 'signal_type' => $type, 'room_id' => $room, 'target_user_id' => (int) $target, 'signal_id' => $signal['id'], 'server_time' => $signal['server_time'], 'sent_count' => $result['sent_count'], 'time' => gmdate('c')]);
        $this->event('signal_forwarded', ['room' => $room, 'from' => (string) $member['user_id'], 'to' => $target, 'kind' => substr($type, 5)]);
    }

    public function detach(int $id): void
    {
        if (!isset($this->members[$id])) return;
        $member = $this->members[$id]; unset($this->members[$id], $this->rates['ws:' . $id]);
        if (isset($this->sessions[$member['session_id']])) $this->sessions[$member['session_id']]['active'] = null;
        videochat_presence_remove_connection($this->presence, $member['connection_id'], $this->sender);
        $room = $member['room_id'];
        foreach ($this->rooms[$room]['failed'] ?? [] as $edge => $_) if (in_array((string) $member['user_id'], explode('|', $edge), true)) unset($this->rooms[$room]['failed'][$edge]);
        $this->event('leave', ['room' => $room, 'id' => (string) $member['user_id']]);
        $this->broadcast($room, 'left');
    }

    public function tick(): void
    {
        $now = microtime(true) * 1000;
        foreach ($this->rooms as $room => $state) {
            $changed = false;
            foreach ($state['failed'] as $edge => $expires) if ($expires <= $now) { unset($this->rooms[$room]['failed'][$edge]); $changed = true; }
            if ($changed) $this->broadcast((string) $room, 'repair_cooldown');
        }
        foreach ($this->sessions as $sid => $session) if ($session['expires'] <= time()) { if ($session['active'] !== null) $this->runtime->close($session['active'], 1008, 'Session expired'); unset($this->sessions[$sid]); }
        foreach ($this->rates as $key => $entry) if (time() - $entry['start'] >= 60) unset($this->rates[$key]);
    }
}

// Requiring the head supplies the admission and topology controller to other
// transports. Only invoking this file directly should start the CLI listeners.
if (realpath($_SERVER['SCRIPT_FILENAME']) !== __FILE__) return;

try {
    $options = json_decode(getenv('KINGRT_PHP_OPTIONS') ?: '{}', true, 32, JSON_THROW_ON_ERROR);
    if (!is_array($options)) throw new InvalidArgumentException('Invalid PHP head options');
    $options['socketRuntime'] ??= ($options['requireKingExtension'] ?? false) ? 'king' : 'streams';
    if (!in_array($options['socketRuntime'], ['king', 'streams'], true) || (($options['requireKingExtension'] ?? false) && $options['socketRuntime'] !== 'king')) throw new RuntimeException('Native King socket mode is required for this host');
    $runtime = $options['socketRuntime'] === 'king'
        ? new KingrtNativeSocketRuntime($options['host'] ?? '127.0.0.1', $options['port'] ?? 0, $options['heartbeatMs'] ?? 15000, $options['maxConnections'] ?? 256)
        : new KingrtPhpSocketRuntime($options['host'] ?? '127.0.0.1', $options['port'] ?? 0, $options['heartbeatMs'] ?? 15000, $options['maxConnections'] ?? 256);
    new KingrtPhpHead($runtime, $options);
    fwrite(STDOUT, json_encode(['event' => 'ready', ...$runtime->address(), 'runtime' => 'php', 'controlContract' => VIDEOCHAT_GOSSIPMESH_CONTRACT]) . "\n");
    $runtime->run();
} catch (Throwable $error) {
    fwrite(STDERR, 'PHP head stopped: ' . get_class($error) . ': ' . $error->getMessage() . "\n");
    exit(1);
}
