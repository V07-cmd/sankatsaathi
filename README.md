# SankatSaathi

Voice-and-photo-first civic and utility complaint routing agent for India, powered by Sarvam AI APIs.

## Files
- `routing_rules.json` — 4-department routing matrix (Municipality, Electricity/DISCOM, PWD/NHAI, Traffic Police) with keywords, SLAs, and escalation targets.
- `server.js` — Express backend exposing `POST /api/report`, `POST /api/escalate`, `GET /api/rules`, and `GET /api/health`.
- `index.html` — Single-file responsive frontend (Tailwind CSS + Vanilla JS) with built-in **Mock Mode** (`USE_LIVE_API = false` by default).

## Quick Start

### 1. Instant Demo (No Backend Needed)
Open `index.html` directly in any browser. Mock Mode is active by default, including routing, formal letter drafting, auto-escalation, `MediaRecorder` voice capture, and Web Speech API voice playback.

### 2. Live Sarvam AI API Mode
```bash
npm install
copy .env.example .env
# Add your SARVAM_API_KEY in .env
npm start
```
Then open `http://localhost:3000` and switch the header toggle to **Live Sarvam API**.
