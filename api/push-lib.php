<?php
/**
 * Web Push for the pre-drive reminder: VAPID keys, subscription files, when a push is due, and sending.
 * Included by api/push.php (browser subscribes) and cron/push-send.php (every minute). Not an endpoint.
 *
 * Privacy: a subscription stores only the browser's push endpoint and the Morning/Evening departure times.
 * Trips (places) never leave the browser. The push carries no payload; the service worker wakes up, reads
 * the trips it keeps in IndexedDB, fetches the forecast through /api and writes the notification itself.
 *
 * Settings (config.local.php or environment): VAPID_PRIVATE_KEY (PEM, P-256), VAPID_SUBJECT (mailto: or
 * https: contact for push services; defaults to SITE_URL). Generate a key with: php scripts/vapid-key.php
 */

declare(strict_types=1);

if (realpath((string) ($_SERVER['SCRIPT_FILENAME'] ?? '')) === __FILE__) {
    http_response_code(404);
    exit;
}

require_once __DIR__ . '/common.php';

/** Push services browsers use. An endpoint on any other host is refused, so the server only calls these. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'];
const PUSH_MAX_SUBS = 5000;
/** A subscription the app has not refreshed for this long is dropped (the app re-sends on every open). */
const PUSH_STALE_DAYS = 60;
/** Send when the departure is this many seconds away (cron runs every minute, a few seconds late). */
const PUSH_LEAD_MIN_S = 10 * 60;
const PUSH_LEAD_MAX_S = 20 * 60 + 30;
const MYT = 8 * 3600;

function push_setting(string $key): string
{
    $v = cfg($key);
    if ($v === null || $v === '') $v = getenv($key) ?: '';
    return trim((string) $v);
}

function b64url(string $s): string { return rtrim(strtr(base64_encode($s), '+/', '-_'), '='); }

/** @return array{key: OpenSSLAsymmetricKey, public: string}|null  public = uncompressed P-256 point, base64url */
function vapid_keys(): ?array
{
    static $k = false;
    if ($k !== false) return $k;
    $k = null;
    $pem = str_replace('\n', "\n", push_setting('VAPID_PRIVATE_KEY'));
    if ($pem === '') return null;
    $key = @openssl_pkey_get_private($pem);
    if ($key === false) return null;
    $d = openssl_pkey_get_details($key);
    if (!is_array($d) || ($d['ec']['curve_name'] ?? '') !== 'prime256v1') return null;
    $pad = fn(string $b) => str_pad($b, 32, "\0", STR_PAD_LEFT);
    $k = ['key' => $key, 'public' => b64url("\x04" . $pad($d['ec']['x']) . $pad($d['ec']['y']))];
    return $k;
}

/** DER ECDSA signature → the 64-byte r||s form JWT ES256 needs. */
function der_to_jose(string $der): ?string
{
    $pos = 2;
    if (ord($der[1] ?? "\0") & 0x80) $pos += ord($der[1]) & 0x7f;
    $int = function () use ($der, &$pos): ?string {
        if (($der[$pos] ?? '') !== "\x02") return null;
        $len = ord($der[$pos + 1]);
        $v = substr($der, $pos + 2, $len);
        $pos += 2 + $len;
        return str_pad(ltrim($v, "\0"), 32, "\0", STR_PAD_LEFT);
    };
    $r = $int();
    $s = $int();
    return ($r === null || $s === null || strlen($r) !== 32 || strlen($s) !== 32) ? null : $r . $s;
}

function vapid_auth(string $endpoint, int $now): ?string
{
    $keys = vapid_keys();
    if (!$keys) return null;
    $u = parse_url($endpoint);
    $sub = push_setting('VAPID_SUBJECT') ?: (string) cfg('SITE_URL', '');
    if ($sub === '') $sub = 'mailto:admin@localhost';
    $head = b64url((string) json_encode(['typ' => 'JWT', 'alg' => 'ES256']));
    $claims = b64url((string) json_encode(['aud' => $u['scheme'] . '://' . $u['host'], 'exp' => $now + 12 * 3600, 'sub' => $sub], JSON_UNESCAPED_SLASHES));
    if (!openssl_sign("$head.$claims", $der, $keys['key'], OPENSSL_ALGO_SHA256)) return null;
    $sig = der_to_jose($der);
    return $sig === null ? null : "vapid t=$head.$claims." . b64url($sig) . ", k={$keys['public']}";
}

function push_host_ok(string $endpoint): bool
{
    $u = parse_url($endpoint);
    if (!is_array($u) || ($u['scheme'] ?? '') !== 'https' || empty($u['host']) || isset($u['user']) || isset($u['port'])) return false;
    $h = strtolower($u['host']);
    foreach (PUSH_HOSTS as $ok) {
        if ($h === $ok || str_ends_with($h, '.' . $ok)) return true;
    }
    return false;
}

function push_dir(): string { return CACHE_DIR . DIRECTORY_SEPARATOR . 'push'; }
function push_file(string $endpoint): string { return push_dir() . DIRECTORY_SEPARATOR . hash('sha256', $endpoint) . '.json'; }

/** @return array{endpoint:string, morning:?string, evening:?string, updated:int, sent:array<string,string>}|null */
function push_load(string $file): ?array
{
    $s = json_decode((string) @file_get_contents($file), true);
    return is_array($s) && isset($s['endpoint']) ? $s + ['morning' => null, 'evening' => null, 'updated' => 0, 'sent' => []] : null;
}

/** 'HH:MM' → that time (MYT) on the MYT calendar day of $dayRef, as a Unix time. */
function myt_at(string $hhmm, int $dayRef): int
{
    [$h, $m] = array_map('intval', explode(':', $hhmm));
    $midnight = intdiv($dayRef + MYT, 86400) * 86400 - MYT;
    return $midnight + $h * 3600 + $m * 60;
}

/**
 * The departure a push is due for at $now, or null: Morning or Evening leaving 10 to 20 minutes from now
 * and not sent yet. Also looks at tomorrow, for a departure just after midnight.
 * @return array{preset:string, depart:int, day:string}|null
 */
function push_due(array $sub, int $now): ?array
{
    foreach (['morning', 'evening'] as $p) {
        $t = $sub[$p] ?? null;
        if (!is_string($t) || !preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', $t)) continue;
        foreach ([myt_at($t, $now), myt_at($t, $now + 86400)] as $dep) {
            $lead = $dep - $now;
            if ($lead < PUSH_LEAD_MIN_S || $lead > PUSH_LEAD_MAX_S) continue;
            $day = gmdate('Y-m-d', $dep + MYT);
            if (($sub['sent'][$p] ?? '') !== $day) return ['preset' => $p, 'depart' => $dep, 'day' => $day];
        }
    }
    return null;
}

/** POST an empty push. Returns the HTTP status (0 = network error). */
function push_send(string $endpoint, int $now): int
{
    $auth = vapid_auth($endpoint, $now);
    if ($auth === null) return 0;
    // Test hook for the cron script only (CLI): same path on a fake push service.
    $o = PHP_SAPI === 'cli' ? (string) getenv('RAINCHECK_PUSH_OVERRIDE') : '';
    $ch = curl_init($o !== '' ? rtrim($o, '/') . (parse_url($endpoint, PHP_URL_PATH) ?? '/') : $endpoint);
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => '',
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 10,
        CURLOPT_FOLLOWLOCATION => false,
        // The reminder is useless once the drive has started: let the push service drop it after 10 min.
        CURLOPT_HTTPHEADER => ['Authorization: ' . $auth, 'TTL: 600', 'Urgency: high', 'Content-Length: 0'],
    ]);
    curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    return $status;
}
