# SankatSaathi — Deployment, Supabase & Backup Guide (Teammate B)

## 1. Security Checklist
- Never commit `.env`, `data/`, `storage/`, or API keys.
- Rotate any key that was ever committed to Git history (`SARVAM_API_KEY` on https://dashboard.sarvam.ai).
- Frontend is served exclusively from `public/` (`server.js`, `.env`, `lib/`, `data/`, `storage/` are never exposed statically).
- Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`) and sliding-window rate limits are enabled.

## 2. Supabase Setup (Postgres + PostGIS + Auth + Private Storage)
1. Create a Supabase project.
2. Open **SQL Editor** and run `supabase/schema.sql`.
3. In **Storage**, create a **private** bucket named `case-evidence` (`Public bucket = OFF`).
4. In **Authentication → Providers**, enable **Email** and **Google** (Phone OTP requires an SMS provider such as Twilio/Msg91).
5. Copy these environment variables into your host (never commit them):
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` (server-side only! Never expose in `public/index.html`)
   - `SARVAM_API_KEY`
   - `TEST_EMAIL_ALLOWLIST` (only test email addresses until real ones are verified)
   - `NODE_ENV=production` (enables `Secure` cookie flag on HTTPS)

## 3. Deploying with HTTPS
- **Render / Railway / Fly.io / Cloud Run**: Point start command to `npm start`, set `PORT` and env vars above. Managed TLS provides HTTPS automatically.
- **VPS (Nginx + Let's Encrypt)**: Reverse-proxy port `443` → `http://127.0.0.1:3000`, set `X-Forwarded-For` and `X-Forwarded-Proto https`.

## 4. Backups
Run `./scripts/backup.sh` via cron (e.g., daily at `02:00`):
- Backs up `data/` and `storage/private_photos/` into timestamped `.tar.gz` archives (keeping the last 14 backups).
- If `SUPABASE_DB_URL` is set and `pg_dump` is installed, also dumps Postgres (`supabase_<ts>.sql.gz`).
- Enable automated daily backups in the Supabase Dashboard as well.

## 5. Email Safety
`lib/email.js` runs in **test mode** (`data/email_outbox.json`). It only marks emails as `queued_test` for addresses in `TEST_EMAIL_ALLOWLIST` (plus `@example.com` / `.test`). Non-allowlisted recipients are recorded as `blocked_unverified_recipient` and never contacted.
