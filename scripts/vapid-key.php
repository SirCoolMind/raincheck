<?php
// Prints a new VAPID key pair for push reminders. Paste the line it prints into api/config.local.php.
// Usage: php scripts/vapid-key.php
$k = openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC]);
if ($k === false) {
    fwrite(STDERR, "openssl could not make an EC key\n");
    exit(1);
}
openssl_pkey_export($k, $pem);
echo "    'VAPID_PRIVATE_KEY' => " . var_export(trim($pem), true) . ",\n";
