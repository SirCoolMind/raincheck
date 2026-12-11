<?php
// Fake push service for tests/php/smoke.php: records each push (path + headers) as a JSON line in
// FAKE_PUSH_OUT and answers 201, or 410 Gone for paths under /gone (an expired subscription).
$line = json_encode([
    'path' => parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH),
    'auth' => $_SERVER['HTTP_AUTHORIZATION'] ?? '',
    'ttl' => $_SERVER['HTTP_TTL'] ?? '',
    'body' => file_get_contents('php://input'),
]);
file_put_contents((string) getenv('FAKE_PUSH_OUT'), $line . "\n", FILE_APPEND | LOCK_EX);
http_response_code(str_starts_with((string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH), '/gone') ? 410 : 201);
