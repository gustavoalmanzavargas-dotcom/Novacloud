import dotenv from 'dotenv';
import pg from 'pg';
import bcrypt from 'bcryptjs';

dotenv.config();
const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const password = String(process.env.ADMIN_PASSWORD || '');
const displayName = String(process.env.ADMIN_NAME || 'Nova Administrator').trim();
if (!process.env.DATABASE_URL || !email || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
  throw new Error('DATABASE_URL, ADMIN_EMAIL, and an ADMIN_PASSWORD of 12-72 bytes are required');
}

const passwordHash = await bcrypt.hash(password, 12);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query(
    // The operator typed this address at install time, so it starts
    // verified; password_changed_at invalidates any older sessions.
    `INSERT INTO users (email, display_name, password_hash, role, email_verified_at, password_changed_at)
     VALUES ($1, $2, $3, 'admin', NOW(), NOW())
     ON CONFLICT (email) DO UPDATE
       SET display_name = EXCLUDED.display_name,
           password_hash = EXCLUDED.password_hash,
           password_changed_at = NOW(),
           failed_logins = 0, locked_until = NULL,
           active = TRUE`,
    [email, displayName, passwordHash],
  );
  console.log(`Administrator ${email} is ready.`);
} finally {
  await client.end();
}
