# SankatSaathi

Voice-and-photo-first civic and utility complaint routing agent for India, powered by Sarvam AI APIs.

## Files
- `public/index.html` — Responsive frontend served strictly from `public/` (never exposes backend files).
- `server.js` — Express server with security headers, rate limiting, Sarvam STT/LLM/TTS + caching, and grounded authority search.
- `routes/teammate_b.js` — Auth, roles (`citizen`, `officer`, `admin`), and the five agreed case APIs:
  - `POST /api/reports`
  - `GET /api/cases/:id`
  - `POST /api/cases/:id/replies`
  - `POST /api/cases/:id/evidence`
  - `GET /api/hazards`
- `lib/` — `auth.js`, `db.js`, `state_machine.js`, `photo_security.js` (magic-byte validation + EXIF/GPS stripping + private storage), `rate_limit.js`, `email.js` (test-mode allowlist outbox), `scheduler.js` (idempotent overdue-case escalation), `geo_lookup.js`.
- `supabase/schema.sql` — Postgres + PostGIS schema with strict Row Level Security policies.
- `DEPLOYMENT.md` & `scripts/backup.sh` — HTTPS deployment and backup checklist.
- `tests/verify_teammate_b.js` — End-to-end verification suite.

## Quick Start
```bash
npm install
cp .env.example .env
# Add SARVAM_API_KEY (and optional SUPABASE_* vars) in .env
npm start
```
Then open `http://localhost:3000`. Run `node tests/verify_teammate_b.js` to verify all backend, security, auth, isolation, metadata-stripping, state-machine, and escalation checks.
