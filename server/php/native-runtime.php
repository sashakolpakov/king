<?php

declare(strict_types=1);

/** Original King extension owns every WebSocket byte; PHP streams serve HTTP only. */
final class KingrtNativeSocketRuntime implements KingrtHeadSocketRuntime
{
    public Closure $onRequest;
    public Closure $onMessage;
    public Closure $onClose;
    public Closure $onTick;
    private KingrtPhpSocketRuntime $http;
    private King\WebSocket\Server $server;
    private array $clients = [];
    // HTTP connection IDs are positive. A disjoint negative namespace cannot
    // collide after a long-running host has handled many health/API requests.
    private int $nextClient = -1;
    private int $websocketPort;

    public function __construct(string $host, int $port, private int $heartbeatMs = 15000, private int $maxConnections = 256)
    {
        if (!extension_loaded('king') || !class_exists(King\WebSocket\Server::class) || !function_exists('king_websocket_send')) throw new RuntimeException('The actual King PHP extension is required for native socket mode');
        $this->http = new KingrtPhpSocketRuntime($host, $port, $heartbeatMs, $maxConnections);
        $temporary = @stream_socket_server('tcp://' . $host . ':0', $errorNumber, $errorMessage);
        if ($temporary === false) throw new RuntimeException('Could not reserve a native WebSocket port');
        $address = stream_socket_get_name($temporary, false);
        $this->websocketPort = (int) substr($address, strrpos($address, ':') + 1);
        fclose($temporary);
        foreach (['king.tcp_connect_timeout_ms' => 20, 'king.websocket_default_max_payload_size' => 65536, 'king.websocket_default_max_queued_messages' => 64, 'king.websocket_default_max_queued_bytes' => 262144] as $name => $expected) {
            if ((int) ini_get($name) !== $expected) throw new RuntimeException('Native King head requires its bounded startup INI profile; launch through adapter.mjs');
        }
        // Use immutable startup INI values. No need to enable King's broader
        // userland configuration-override permission for this minimal head.
        $this->server = new King\WebSocket\Server($host, $this->websocketPort);
        // accept() opens the persistent native listener lazily. A short empty
        // poll binds it before publishing readiness; timeout is the expected result.
        try { $unexpected = $this->server->accept(); $unexpected->close(1008, 'Head is starting'); }
        catch (Throwable $error) { if (!str_contains(strtolower($error->getMessage()), 'timed out')) throw $error; }
        $this->http->onRequest = fn(int $id, array $request) => ($this->onRequest)($id, $request);
        $this->http->onMessage = fn(int $id, string $message) => $this->http->close($id, 1003, 'WebSockets require the native listener');
        $this->http->onClose = fn(int $id) => ($this->onClose)($id);
        $this->http->onTick = function (): void { $this->poll(); ($this->onTick)(); };
    }

    public function address(): array
    {
        return [...$this->http->address(), 'websocketPort' => $this->websocketPort, 'socketRuntime' => 'king'];
    }

    public function response(int $id, int $status, array $payload): void
    {
        if (!isset($this->clients[$id])) { $this->http->response($id, $status, $payload); return; }
        // Native accept has already performed the wire upgrade. This branch is
        // only a final race-safe recheck after the proxy's HTTP admission probe.
        $this->send($id, ['type' => 'system/error', ...$payload]);
        $this->close($id, 1008, 'Connection admission rejected');
    }

    public function upgrade(int $id, array $request): bool
    {
        return isset($this->clients[$id]) && !$this->clients[$id]['admitted'] && ($this->clients[$id]['admitted'] = true);
    }

    public function send(int $id, array $payload): bool
    {
        if (!isset($this->clients[$id])) return false;
        try {
            return king_websocket_send($this->clients[$id]['connection'], json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)) === true;
        } catch (Throwable) { $this->close($id, 1011, 'Native signaling write failed'); return false; }
    }

    public function close(int $id, int $code = 1008, string $reason = ''): void
    {
        if (!isset($this->clients[$id])) { $this->http->close($id, $code, $reason); return; }
        $connection = $this->clients[$id]['connection'];
        unset($this->clients[$id]);
        try { king_client_websocket_close($connection, $code, substr($reason, 0, 100)); } catch (Throwable) {}
        ($this->onClose)($id);
    }

    private function accept(): void
    {
        try { $connection = $this->server->accept(); }
        catch (Throwable $error) {
            if (str_contains(strtolower($error->getMessage()), 'timed out')) return;
            // Malformed handshakes affect one connection, not existing members.
            return;
        }
        if (count($this->clients) >= $this->maxConnections) { $connection->close(1008, 'Connection capacity reached'); return; }
        $info = $connection->getInfo();
        if (!array_key_exists('last_received_is_binary', $info) || !array_key_exists('received_pong_count', $info)) {
            $connection->close(1011, 'Native frame metadata support is required');
            throw new RuntimeException('King native receive metadata patch is required; refusing an unverified transport');
        }
        if (($info['max_payload_size'] ?? 0) < 1 || $info['max_payload_size'] > 65536 || ($info['max_queued_messages'] ?? 0) < 1 || $info['max_queued_messages'] > 64 || ($info['max_queued_bytes'] ?? 0) < 1 || $info['max_queued_bytes'] > 262144) {
            $connection->close(1011, 'Native frame bounds were not applied');
            throw new RuntimeException('King native frame/queue bounds are required; refusing an unbounded transport');
        }
        $headers = [];
        foreach ($info['headers'] ?? [] as $name => $values) {
            if (!is_array($values)) $values = [$values];
            if (count($values) !== 1) { $connection->close(1002, 'Duplicate headers'); return; }
            $headers[strtolower((string) $name)] = (string) $values[0];
        }
        $parts = parse_url($info['id'] ?? '');
        $target = ($parts['path'] ?? '/') . (isset($parts['query']) ? '?' . $parts['query'] : '');
        $id = $this->nextClient--;
        $now = microtime(true) * 1000;
        $this->clients[$id] = ['connection' => $connection, 'admitted' => false, 'pongCount' => $info['received_pong_count'], 'pongAt' => $now, 'pingAt' => $now];
        ($this->onRequest)($id, ['method' => 'GET', 'target' => $target, 'headers' => $headers, 'body' => '', 'remote' => $info['remote_addr'] ?? '127.0.0.1']);
    }

    private function poll(): void
    {
        foreach (array_keys($this->clients) as $id) {
            for ($count = 0; $count < 32 && isset($this->clients[$id]); $count++) {
                $connection = $this->clients[$id]['connection'];
                try {
                    // The procedural original returns '' both for idle and an
                    // empty text frame. The native object API distinguishes
                    // idle (null), so an actual empty frame is still rejected.
                    $message = $connection->receive(0);
                    $info = $connection->getInfo();
                    if ($info['received_pong_count'] !== $this->clients[$id]['pongCount']) {
                        $this->clients[$id]['pongCount'] = $info['received_pong_count'];
                        $this->clients[$id]['pongAt'] = microtime(true) * 1000;
                    }
                    if ($message === null) {
                        if (king_client_websocket_get_status($connection) === 3) $this->close($id, 1001, 'Native connection closed');
                        break;
                    }
                    if ($info['last_received_is_binary']) { $this->send($id, videochat_realtime_error_frame('media_not_supported', 'The head accepts control JSON only')); $this->close($id, 1003); break; }
                    if (preg_match('//u', $message) !== 1) { $this->close($id, 1007); break; }
                    ($this->onMessage)($id, $message);
                } catch (Throwable) { $this->close($id, 1002, 'Native frame validation failed'); break; }
            }
            if (!isset($this->clients[$id])) continue;
            $now = microtime(true) * 1000;
            if ($now - $this->clients[$id]['pingAt'] >= $this->heartbeatMs) {
                if ($now - $this->clients[$id]['pongAt'] >= $this->heartbeatMs * 2) { $this->close($id, 1001, 'Heartbeat expired'); continue; }
                try { king_client_websocket_ping($this->clients[$id]['connection'], ''); $this->clients[$id]['pingAt'] = $now; }
                catch (Throwable) { $this->close($id, 1001, 'Native ping failed'); }
            }
        }
        $this->accept();
        $this->server->getConnections(); // Native registry prunes closed peers.
    }

    public function run(): void
    {
        try { $this->http->run(); }
        finally {
            foreach (array_keys($this->clients) as $id) $this->close($id, 1001, 'Head stopped');
            $this->server->stop();
        }
    }
}
