<?php

declare(strict_types=1);

/** Bounded undirected adaptation of shared/topology.mjs; the wire stays upstream. */
function kingrt_head_topology(array $peerIds, array $failedPairs = []): array
{
    $ids = array_values(array_unique(array_map('strval', $peerIds)));
    sort($ids, SORT_STRING);
    $size = count($ids);
    $limit = min(4, max(1, $size - 1));
    $graph = array_fill_keys($ids, []);
    $available = static fn(string $a, string $b): bool => $a !== $b && !isset($failedPairs[videochat_gossipmesh_link_pair_key($a, $b)]);
    $add = static function (string $a, string $b) use (&$graph, $available, $limit): bool {
        if (!$available($a, $b) || isset($graph[$a][$b]) || count($graph[$a]) >= $limit || count($graph[$b]) >= $limit) return false;
        $graph[$a][$b] = true;
        $graph[$b][$a] = true;
        return true;
    };
    for ($index = 0; $index < $size; $index++) $add($ids[$index], $ids[($index + 1) % $size]);
    $components = static function () use (&$graph, $ids): array {
        $remaining = array_fill_keys($ids, true);
        $groups = [];
        while ($remaining !== []) {
            $queue = [(string) array_key_first($remaining)];
            $group = [];
            for ($index = 0; $index < count($queue); $index++) {
                $id = $queue[$index];
                if (!isset($remaining[$id])) continue;
                unset($remaining[$id]);
                $group[] = $id;
                foreach ($graph[$id] as $neighbor => $_) $queue[] = (string) $neighbor;
            }
            $groups[] = $group;
        }
        return $groups;
    };
    while (count($groups = $components()) > 1) {
        $membership = [];
        foreach ($groups as $index => $group) foreach ($group as $id) $membership[$id] = $index;
        $candidates = [];
        for ($a = 0; $a < $size; $a++) for ($b = $a + 1; $b < $size; $b++) {
            if ($membership[$ids[$a]] !== $membership[$ids[$b]] && $available($ids[$a], $ids[$b])) $candidates[] = [$ids[$a], $ids[$b]];
        }
        usort($candidates, static fn(array $a, array $b): int => (count($graph[$a[0]]) + count($graph[$a[1]])) <=> (count($graph[$b[0]]) + count($graph[$b[1]])) ?: ($a <=> $b));
        $changed = false;
        foreach ($candidates as [$a, $b]) if ($add($a, $b)) { $changed = true; break; }
        if (!$changed) break;
    }
    if (count($components()) > 1 && $size <= 10) {
        $allowed = [];
        foreach ($ids as $a => $id) {
            $allowed[$a] = [];
            foreach ($ids as $b => $other) if ($available($id, $other)) $allowed[$a][] = $b;
        }
        $tree = array_fill_keys($ids, []);
        $degrees = array_fill(0, $size, 0);
        $seen = [];
        $search = static function (int $mask) use (&$search, &$tree, &$degrees, &$seen, $allowed, $ids, $size, $limit): bool {
            if ($mask === (1 << $size) - 1) return true;
            $state = $mask . ':' . implode(',', $degrees);
            if (isset($seen[$state])) return false;
            $seen[$state] = true;
            $reachable = [];
            $queue = [];
            $visited = 0;
            for ($a = 0; $a < $size; $a++) if ($mask & (1 << $a)) {
                $visited++;
                if ($degrees[$a] < $limit) foreach ($allowed[$a] as $b) if (!($mask & (1 << $b))) $queue[] = $b;
            }
            for ($index = 0; $index < count($queue); $index++) {
                $b = $queue[$index];
                if (isset($reachable[$b])) continue;
                $reachable[$b] = true;
                foreach ($allowed[$b] as $next) if (!($mask & (1 << $next))) $queue[] = $next;
            }
            if (count($reachable) + $visited !== $size) return false;
            $edges = [];
            for ($a = 0; $a < $size; $a++) if (($mask & (1 << $a)) && $degrees[$a] < $limit) foreach ($allowed[$a] as $b) {
                if (!($mask & (1 << $b))) $edges[] = [$a, $b];
            }
            usort($edges, static fn(array $a, array $b): int => count($allowed[$a[1]]) <=> count($allowed[$b[1]]) ?: $degrees[$a[0]] <=> $degrees[$b[0]] ?: $a <=> $b);
            foreach ($edges as [$a, $b]) {
                $degrees[$a]++; $degrees[$b]++;
                $tree[$ids[$a]][$ids[$b]] = true; $tree[$ids[$b]][$ids[$a]] = true;
                if ($search($mask | (1 << $b))) return true;
                unset($tree[$ids[$a]][$ids[$b]], $tree[$ids[$b]][$ids[$a]]);
                $degrees[$a]--; $degrees[$b]--;
            }
            return false;
        };
        if ($size > 0 && $search(1)) $graph = $tree;
    }
    $target = $size >= 7 ? 3 : $limit;
    $distances = array_unique([$size >= 7 ? intdiv($size, 2) : 2, ...range(2, max(2, $size - 1))]);
    foreach ($distances as $distance) for ($index = 0; $index < $size; $index++) {
        $a = $ids[$index]; $b = $ids[($index + $distance) % $size];
        if (count($graph[$a]) < $target && count($graph[$b]) < $target) $add($a, $b);
    }
    return array_map(static fn(array $neighbors): array => array_map('strval', array_keys($neighbors)), $graph);
}

/** Exact shortest-path diameter of this supervised graph; -1 means partitioned. */
function kingrt_head_topology_diameter(array $graph): int
{
    $diameter = 0;
    foreach ($graph as $source => $_) {
        $distances = [(string) $source => 0]; $queue = [(string) $source];
        for ($index = 0; $index < count($queue); $index++) {
            $peer = $queue[$index];
            foreach ($graph[$peer] as $neighbor) if (!isset($distances[$neighbor])) {
                $distances[$neighbor] = $distances[$peer] + 1;
                $diameter = max($diameter, $distances[$neighbor]);
                $queue[] = $neighbor;
            }
        }
        if (count($distances) !== count($graph)) return -1;
    }
    return $diameter;
}

/** Preserve the controller while covering any first-seen simple delivery path. */
function kingrt_head_ttl(array $graph, int $maxPeers = 10): int
{
    if (count($graph) <= 1) return 0;
    $originalDefault = min(6, max(2, (int) ceil(log(count($graph) + 1, 2))));
    // The original controller suppresses later copies even if a shorter route
    // retains more TTL. Differing link delays can make its first copy follow
    // any simple path, so shortest-path diameter is insufficient here.
    return min(max(1, $maxPeers - 1), max($originalDefault, count($graph) - 1));
}
