<?php
/**
 * Run every minute from cron (as the PHP-FPM user, so it can write CACHE_DIR):
 *   * * * * * php /var/www/raincheck/cron/push-send.php
 * Sends the pre-drive reminder push 20 minutes before each subscribed Morning/Evening departure, drops
 * subscriptions the push service says are gone (404/410) and ones the app has not refreshed in 60 days.
 * Prints one line per push sent; silent otherwise.
 */

declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require dirname(__DIR__) . '/api/push-lib.php';

if (!vapid_keys()) {
    fwrite(STDERR, "push-send: VAPID_PRIVATE_KEY is not set (see DEPLOY.md)\n");
    exit(1);
}
$now = (int) (getenv('RAINCHECK_PUSH_NOW') ?: time()); // test hook
foreach (@glob(push_dir() . DIRECTORY_SEPARATOR . '*.json') ?: [] as $file) {
    $sub = push_load($file);
    if (!$sub || $sub['updated'] < $now - PUSH_STALE_DAYS * 86400) {
        @unlink($file);
        continue;
    }
    $due = push_due($sub, $now);
    if (!$due) continue;
    // Mark first: a slow push service must not get a second push from the next minute's run.
    $sub['sent'][$due['preset']] = $due['day'];
    atomic_write($file, (string) json_encode($sub, JSON_UNESCAPED_SLASHES));
    $status = push_send($sub['endpoint'], $now);
    if ($status === 404 || $status === 410) @unlink($file);
    echo gmdate('Y-m-d H:i', $now + MYT) . " {$due['preset']} " . substr(basename($file), 0, 8) . " -> $status\n";
}
