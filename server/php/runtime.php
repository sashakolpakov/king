<?php

declare(strict_types=1);

interface KingrtHeadSocketRuntime
{
    public function address(): array;
    public function response(int $id, int $status, array $payload): void;
    public function upgrade(int $id, array $request): bool;
    public function send(int $id, array $payload): bool;
    public function close(int $id, int $code = 1008, string $reason = ''): void;
    public function run(): void;
}

/** Native PHP streams adapter. It deliberately does not impersonate king_* APIs. */
final class KingrtPhpSocketRuntime implements KingrtHeadSocketRuntime
{
    public array $clients = [];
    private $listener;
    private bool $running = true;
    private int $nextClient = 1;
    public Closure $onRequest;
    public Closure $onMessage;
    public Closure $onClose;
    public Closure $onTick;

    public function __construct(string $host, int $port, private int $heartbeatMs = 15000, private int $maxConnections = 256)
    {
        $this->listener = @stream_socket_server('tcp://' . $host . ':' . $port, $errorNumber, $errorMessage, STREAM_SERVER_BIND | STREAM_SERVER_LISTEN);
        if ($this->listener === false) throw new RuntimeException('Could not bind the PHP control-plane listener (errno ' . $errorNumber . ': ' . $errorMessage . ')');
        stream_set_blocking($this->listener, false);
        if (function_exists('pcntl_async_signals')) {
            pcntl_async_signals(true);
            pcntl_signal(SIGTERM, fn() => $this->running = false);
            pcntl_signal(SIGINT, fn() => $this->running = false);
        }
    }

    public function address(): array
    {
        $address = stream_socket_get_name($this->listener, false);
        $separator = strrpos($address, ':');
        return ['host' => substr($address, 0, $separator), 'port' => (int) substr($address, $separator + 1)];
    }

    public function response(int $id, int $status, array $payload): void
    {
        $body = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        $reason = [200 => 'OK', 201 => 'Created', 400 => 'Bad Request', 401 => 'Unauthorized', 403 => 'Forbidden', 404 => 'Not Found', 405 => 'Method Not Allowed', 409 => 'Conflict', 413 => 'Content Too Large', 429 => 'Too Many Requests', 503 => 'Unavailable'][$status] ?? 'Error';
        $this->queue($id, "HTTP/1.1 $status $reason\r\nContent-Type: application/json\r\nContent-Length: " . strlen($body) . "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n" . $body);
        if (isset($this->clients[$id])) $this->clients[$id]['closing'] = true;
    }

    public function upgrade(int $id, array $request): bool
    {
        $headers = $request['headers'];
        $key = $headers['sec-websocket-key'] ?? '';
        if ($request['method'] !== 'GET' || strtolower($headers['upgrade'] ?? '') !== 'websocket' || !in_array('upgrade', array_map('trim', explode(',', strtolower($headers['connection'] ?? ''))), true) || ($headers['sec-websocket-version'] ?? '') !== '13' || strlen(base64_decode($key, true) ?: '') !== 16 || $request['body'] !== '') return false;
        $accept = base64_encode(sha1($key . '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', true));
        $this->queue($id, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n");
        $this->clients[$id]['websocket'] = true;
        return true;
    }

    public function send(int $id, array $payload): bool
    {
        if (!isset($this->clients[$id]) || !$this->clients[$id]['websocket'] || $this->clients[$id]['closing']) return false;
        return $this->frame($id, 1, json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
    }

    private function queue(int $id, string $bytes): bool
    {
        if (!isset($this->clients[$id])) return false;
        if (strlen($this->clients[$id]['output']) + strlen($bytes) > 262144) { $this->drop($id); return false; }
        $this->clients[$id]['output'] .= $bytes;
        return true;
    }

    private function frame(int $id, int $opcode, string $body): bool
    {
        $length = strlen($body);
        return $this->queue($id, chr(0x80 | $opcode) . ($length < 126 ? chr($length) : ($length <= 65535 ? chr(126) . pack('n', $length) : chr(127) . pack('NN', 0, $length))) . $body);
    }

    public function close(int $id, int $code = 1008, string $reason = ''): void
    {
        if (!isset($this->clients[$id]) || $this->clients[$id]['closing']) return;
        if (!$this->clients[$id]['websocket']) { $this->drop($id); return; }
        $this->frame($id, 8, pack('n', $code) . substr($reason, 0, 100));
        if (isset($this->clients[$id])) $this->clients[$id]['closing'] = true;
    }

    private function drop(int $id): void
    {
        if (!isset($this->clients[$id])) return;
        $socket = $this->clients[$id]['socket'];
        unset($this->clients[$id]);
        @fclose($socket);
        ($this->onClose)($id);
    }

    private function readHttp(int $id): void
    {
        $buffer = $this->clients[$id]['input'];
        $end = strpos($buffer, "\r\n\r\n");
        if ($end === false) { if (strlen($buffer) > 16384) $this->drop($id); return; }
        if ($end > 16384) { $this->drop($id); return; }
        $lines = explode("\r\n", substr($buffer, 0, $end));
        if (!preg_match('/^(GET|POST|DELETE|PATCH|OPTIONS) ([^ ]{1,2048}) HTTP\/1\.[01]$/D', array_shift($lines), $parts)) { $this->drop($id); return; }
        $headers = [];
        foreach ($lines as $line) {
            if (!preg_match('/^([!#$%&\'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*)$/D', $line, $field)) { $this->drop($id); return; }
            $name = strtolower($field[1]);
            if (isset($headers[$name])) { $this->drop($id); return; }
            $headers[$name] = trim($field[2]);
        }
        if (isset($headers['transfer-encoding']) || !preg_match('/^[0-9]{1,6}$/D', $headers['content-length'] ?? '0')) { $this->drop($id); return; }
        $length = (int) ($headers['content-length'] ?? 0);
        if ($length > 8192) { $this->response($id, 413, videochat_error_envelope('request_too_large', 'Control requests are limited to 8192 bytes')); return; }
        if (strlen($buffer) < $end + 4 + $length) return;
        $this->clients[$id]['input'] = substr($buffer, $end + 4 + $length);
        $request = ['method' => $parts[1], 'target' => $parts[2], 'headers' => $headers, 'body' => substr($buffer, $end + 4, $length), 'remote' => $this->clients[$id]['remote']];
        ($this->onRequest)($id, $request);
        if (isset($this->clients[$id]) && $this->clients[$id]['websocket']) $this->readFrames($id);
    }

    private function readFrames(int $id): void
    {
        while (isset($this->clients[$id]) && !$this->clients[$id]['closing']) {
            $buffer = $this->clients[$id]['input'];
            if (strlen($buffer) < 2) return;
            $first = ord($buffer[0]); $second = ord($buffer[1]);
            $opcode = $first & 15; $final = (bool) ($first & 128); $length = $second & 127; $offset = 2;
            if (($first & 112) || !($second & 128) || !in_array($opcode, [0, 1, 2, 8, 9, 10], true)) { $this->close($id, 1002, 'Invalid WebSocket frame'); return; }
            if ($length === 126) { if (strlen($buffer) < 4) return; $length = unpack('n', substr($buffer, 2, 2))[1]; $offset = 4; if ($length < 126) { $this->close($id, 1002); return; } }
            elseif ($length === 127) { if (strlen($buffer) < 10) return; $words = unpack('Nhigh/Nlow', substr($buffer, 2, 8)); if ($words['high'] !== 0 || $words['low'] > 65536 || $words['low'] <= 65535) { $this->close($id, 1009, 'Control frame too large'); return; } $length = $words['low']; $offset = 10; }
            if ($length > 65536 || ($opcode >= 8 && (!$final || $length > 125))) { $this->close($id, 1002, 'Invalid control frame'); return; }
            if (strlen($buffer) < $offset + 4 + $length) return;
            $mask = substr($buffer, $offset, 4); $body = substr($buffer, $offset + 4, $length);
            $body = $body ^ substr(str_repeat($mask, intdiv($length + 3, 4)), 0, $length);
            $this->clients[$id]['input'] = substr($buffer, $offset + 4 + $length);
            if ($opcode === 8) { if ($length === 1) $this->close($id, 1002); else $this->close($id, 1000); return; }
            if ($opcode === 9) { $this->frame($id, 10, $body); continue; }
            if ($opcode === 10) { $this->clients[$id]['pongAt'] = microtime(true) * 1000; continue; }
            if ($opcode === 2) { $this->send($id, videochat_realtime_error_frame('media_not_supported', 'The PHP head accepts control JSON only')); $this->close($id, 1003); return; }
            $fragment = $this->clients[$id]['fragment'];
            if (($opcode === 0 && $fragment === null) || ($opcode === 1 && $fragment !== null)) { $this->close($id, 1002); return; }
            $body = ($fragment ?? '') . $body;
            if (strlen($body) > 65536) { $this->close($id, 1009); return; }
            if (!$final) { $this->clients[$id]['fragment'] = $body; continue; }
            $this->clients[$id]['fragment'] = null;
            if (preg_match('//u', $body) !== 1) { $this->close($id, 1007); return; }
            ($this->onMessage)($id, $body);
        }
    }

    public function run(): void
    {
        while ($this->running) {
            $read = [$this->listener]; $write = [];
            foreach ($this->clients as $client) { if (!$client['closing']) $read[] = $client['socket']; if ($client['output'] !== '') $write[] = $client['socket']; }
            $except = null;
            if (@stream_select($read, $write, $except, 0, 100000) === false) continue;
            if (in_array($this->listener, $read, true)) {
                while (($socket = @stream_socket_accept($this->listener, 0, $remote)) !== false) {
                    if (count($this->clients) >= $this->maxConnections) { fclose($socket); continue; }
                    stream_set_blocking($socket, false);
                    $now = microtime(true) * 1000;
                    $this->clients[$this->nextClient++] = ['socket' => $socket, 'remote' => $remote, 'input' => '', 'output' => '', 'websocket' => false, 'closing' => false, 'fragment' => null, 'openedAt' => $now, 'pongAt' => $now, 'pingAt' => $now];
                }
            }
            foreach (array_keys($this->clients) as $id) {
                if (!isset($this->clients[$id])) continue;
                $socket = $this->clients[$id]['socket'];
                if (in_array($socket, $read, true)) {
                    $bytes = @fread($socket, 16384);
                    if ($bytes === false || ($bytes === '' && feof($socket))) { $this->drop($id); continue; }
                    $this->clients[$id]['input'] .= $bytes;
                    if (strlen($this->clients[$id]['input']) > 131072) { $this->close($id, 1009); continue; }
                    if ($this->clients[$id]['websocket']) $this->readFrames($id); else $this->readHttp($id);
                }
                if (!isset($this->clients[$id])) continue;
                if (in_array($socket, $write, true)) {
                    $written = @fwrite($socket, $this->clients[$id]['output']);
                    if ($written === false) { $this->drop($id); continue; }
                    $this->clients[$id]['output'] = substr($this->clients[$id]['output'], $written);
                }
                if (!isset($this->clients[$id])) continue;
                $now = microtime(true) * 1000;
                if ($this->clients[$id]['closing'] && $this->clients[$id]['output'] === '') { $this->drop($id); continue; }
                if (!$this->clients[$id]['websocket'] && $now - $this->clients[$id]['openedAt'] > 5000) { $this->drop($id); continue; }
                if ($this->clients[$id]['websocket'] && !$this->clients[$id]['closing'] && $now - $this->clients[$id]['pingAt'] >= $this->heartbeatMs) {
                    if ($now - $this->clients[$id]['pongAt'] >= $this->heartbeatMs * 2) { $this->close($id, 1001, 'Heartbeat expired'); continue; }
                    $this->frame($id, 9, ''); $this->clients[$id]['pingAt'] = $now;
                }
            }
            ($this->onTick)();
        }
        foreach (array_keys($this->clients) as $id) $this->drop($id);
        fclose($this->listener);
    }
}
