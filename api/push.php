<?php
/**
 * GET  /api/push.php                                   → {publicKey} (VAPID), or 503 not_configured
 * POST /api/push.php {endpoint, morning?, evening?}    → {ok:true}   subscribe or update the departure times
 * POST /api/push.php {endpoint, remove:true}           → {ok:true}   unsubscribe
 *
 * Stores only the push endpoint and the two departure times ('HH:MM' MYT, or null to pause). See push-lib.php.
 */

declare(strict_types=1);
require __DIR__ . '/push-lib.php';

send_security_headers();
cors_same_origin();
same_site_guard();

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'GET') {
    rate_limit('push-key', 30);
    $keys = vapid_keys();
    if (!$keys) json_error(503, 'not_configured', 'Push reminders are not set up on this server.');
    json_out(['publicKey' => $keys['public']], 200, ['Cache-Control' => 'public, max-age=3600']);
}
if ($method !== 'POST') {
    json_error(405, 'method_not_allowed', 'Only GET and POST are supported.', ['Allow' => 'GET, POST, OPTIONS']);
}
rate_limit('push', (int) (rc_env('RAINCHECK_PUSH_PER_MIN') ?? 10)); // override: local dev server only
if (!vapid_keys()) json_error(503, 'not_configured', 'Push reminders are not set up on this server.');

$raw = file_get_contents('php://input', false, null, 0, 4096);
$in = json_decode($raw === false ? '' : $raw, true);
if (!is_array($in)) json_error(400, 'bad_request', 'Send JSON.');
$endpoint = (string) ($in['endpoint'] ?? '');
if (strlen($endpoint) > 1024 || !push_host_ok($endpoint)) json_error(422, 'bad_endpoint', 'That is not a browser push address.');
$file = push_file($endpoint);

if (!empty($in['remove'])) {
    @unlink($file);
    json_out(['ok' => true]);
}

$time = function (string $k) use ($in): ?string {
    $v = $in[$k] ?? null;
    if ($v === null) return null;
    if (!is_string($v) || !preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', $v)) json_error(422, 'bad_time', "$k must be HH:MM or null.");
    return $v;
};
$morning = $time('morning');
$evening = $time('evening');

if (!is_file($file) && count(@glob(push_dir() . DIRECTORY_SEPARATOR . '*.json') ?: []) >= PUSH_MAX_SUBS) {
    json_error(503, 'full', 'Push reminders are full on this server.');
}
$old = push_load($file);
$sub = ['endpoint' => $endpoint, 'morning' => $morning, 'evening' => $evening, 'updated' => time(), 'sent' => $old['sent'] ?? []];
if (!ensure_dir(push_dir()) || !atomic_write($file, (string) json_encode($sub, JSON_UNESCAPED_SLASHES))) {
    json_error(500, 'storage', 'Could not save the reminder.');
}
json_out(['ok' => true]);
