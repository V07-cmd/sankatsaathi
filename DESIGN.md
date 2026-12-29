# SankatSaathi Design Decisions

Derived from the actual subject — **Indian municipal & utility grievance routing** (printed PWD/DISCOM dispatch slips, highway milestone boards, and municipal register sheets) — rather than generic SaaS or AI defaults.

## Subject
A voice-and-photo civic complaint router for India (22 scheduled languages + English) that prepares department-ready complaint drafts, enforces SLA tracking, and surfaces life-safety numbers (112 / 1912) without waiting on an AI model.

## Hero
Always show the real product mechanism: a readable complaint dispatch slip (`SS-2026-4182`, department, 24h SLA, `Drafted — not sent` status, helpline) next to a concrete claim about what the tool does **and** one honest limit it admits. No decorative glow blobs or floating particles.

## Colour Palette & Why
- **Canvas (`#eef1f4`):** cool drafting-slate off-white, inspired by municipal register paper and readable on bright outdoor phone screens.
- **Surface (`#ffffff`) & Rule (`#cfd6de`):** crisp `1px` printed rules, no frosted-glass blur or soft glow shadows.
- **Ink (`#151b23`) & Muted (`#46515e`):** cool stamp charcoal derived from the slate canvas.
- **Primary / Official Stamp (`#163a70`):** Ashoka Signal Blue — drawn from Indian postal/highway/government board blue, never electric cyan or Tailwind `indigo-500`.
- **Hazard / Caution (`#b42318` / `#9a5b00`):** reserved strictly for real emergencies (`112`, `1912`), live-wire warnings, and overdue SLAs — never decorative.
- **Verified / Closed (`#146c43`):** signal green for completed steps and verified fixes.

## Typeface & Why
- **UI & Headings:** `IBM Plex Sans` paired with `Noto Sans` scripts for Devanagari, Bengali, Tamil, Telugu, Kannada, Malayalam, Gujarati, Gurmukhi, Oriya, and Nastaliq Urdu. Chosen for high legibility on small screens and dense civic forms.
- **Dispatch IDs, SLAs, Hashes & Metadata:** `IBM Plex Mono` with tabular numerals (`font-variant-numeric: tabular-nums`) so ticket codes and countdown timers align like a printed ledger.

## Copy Rules
- Cover-the-logo test: every headline and button must name something real about civic complaints (departments, SLAs, `112`/`1912`, languages, draft-only notices).
- Never use category filler: no "AI-powered", "Smart Governance", "streamline", "transform your workflow", or "get started free".
- Admit real limits plainly: notices are drafted only (not auto-submitted to government portals), and demo department replies are simulated.

## Layout & Motion Rules
- Break symmetry intentionally (asymmetric opening spread with a real dispatch slip on the right; single tight What-we-do / What-we-don't-do strip instead of 3–4 equal icon cards).
- Sideways section carousel (`01 Report` ↔ `02 Tracker` ↔ `03 Feed` ↔ `04 Call`) via tabs, spread arrows, chapter dots, `Alt+←/→`, and mobile swipe.
- Restraint in motion: animate only meaningful state transitions (section slide, real Web Audio FFT waveform while recording, pipeline progress tied to real steps, SLA bar width, ScrollTrigger story spine). Zero floating particles or unrequested glow loops.
- Emergency warnings (`#emergencySafetyBanner`, `112 Danger`) render immediately with zero animation delay.
- Respect `prefers-reduced-motion: reduce`.

## Avoid
- Purple-to-blue gradients, deep-navy + electric-cyan glow, or cream + high-contrast serif + terracotta defaults.
- Icon-in-a-square feature grids repeating the same sentence length.
- Decorative particles, simulated microphone waveforms, or fictional complaint statuses.
