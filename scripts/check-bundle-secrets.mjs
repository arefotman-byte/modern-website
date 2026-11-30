// Invariant I5 (browser half): no server secret ends up in files sent to browsers.
// CI builds with sentinel values in every secret variable, then this scans every
// client-facing build output for those sentinels and for real key shapes.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const SECRET_VARS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'TURNSTILE_SECRET_KEY',
  'OTP_PEPPER',
  'CRON_SECRET',
  'TWILIO_AUTH_TOKEN',
  'DATABASE_URL',
];
const KEY_SHAPES = [/\bsk_(live|test)_[A-Za-z0-9]{8,}/, /\brk_(live|test)_[A-Za-z0-9]{8,}/, /\bwhsec_[A-Za-z0-9]{8,}/, /postgres(ql)?:\/\/[^\s"']+:[^\s"']+@/];
const CLIENT_DIRS = ['.next/static', 'public'];

const sentinels = SECRET_VARS.map((name) => [name, process.env[name]]).filter(([, v]) => v && v.length >= 12);
if (process.env.REQUIRE_SENTINELS === '1' && sentinels.length !== SECRET_VARS.length) {
  console.error('Set every secret variable to a sentinel value before building, e.g. in CI.');
  process.exit(2);
}

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const findings = [];
let scanned = 0;
for (const dir of CLIENT_DIRS) {
  for await (const file of walk(dir)) {
    if ((await stat(file)).size > 20 * 1024 * 1024) continue;
    const text = await readFile(file, 'utf8');
    scanned++;
    for (const [name, value] of sentinels) if (text.includes(value)) findings.push(`${file}: contains the value of ${name}`);
    for (const re of KEY_SHAPES) if (re.test(text)) findings.push(`${file}: matches ${re}`);
  }
}

if (scanned === 0) {
  console.error('No client build output found. Run `next build` first.');
  process.exit(2);
}
if (findings.length) {
  console.error(`SECRET LEAK in client bundle:\n${findings.join('\n')}`);
  process.exit(1);
}
console.log(`ok: ${scanned} client files scanned, ${sentinels.length} secret sentinels and ${KEY_SHAPES.length} key patterns absent`);
