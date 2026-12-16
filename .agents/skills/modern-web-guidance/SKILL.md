---
name: modern-web-guidance
description: Modern Web Guidance standard (BASELINE WIDELY AVAILABLE, INP/performance, npx modern-web-guidance@latest).
---

# Modern Web Guidance Standard (`N-2026-1125-017`)

**Adopted:** `2026-11-27` (Jason's direction, confirmed 26 Nov 2026 via Agent Note `N-2026-1125-017` / Jarvis `R-N-2026-1125-017-01`)  
**Queue Item:** `Q-2026-1126-007`  
**Applies to:** **ALL** fleet web builds, redesigns, page-level work, and recurring fleet sweeps across all marketing websites and web apps.

---

## 1. Scope & Execution Rules

1. **Point-of-work pass on every build, redesign, or substantial page change:**  
   Whenever a site or substantial page work is built, redesigned, or significantly modified, agents run a Modern Web Guidance (`MWG`) pass using `npx modern-web-guidance@latest`. Findings are advisory (they do not block a merge or deploy), must be cited by guide/rule name, and must either be actioned or consciously declined with the decision recorded per [`change-recording-rule.md`](./change-recording-rule.md).
2. **Baseline Target for All Fleet Production Sites:**  
   **`BASELINE WIDELY AVAILABLE`**. Every project's agent instructions (`AGENTS.md` / `CLAUDE.md`) declares `BASELINE WIDELY AVAILABLE`. Agents reach for Widely Available platform features first; anything newer requires an explicit lightweight fallback and a recorded technical reason.
3. **Volatile Features & Origin Trials:**  
   Disabled on all production fleet projects (`set-allow-volatile-features` and `set-allow-origin-trials` switches stay off). Testbed projects may enable them only with an explicit rationale recorded in the change ledger.
4. **Performance Guides & Interaction to Next Paint (INP):**  
   Performance guides are strictly in scope, with special emphasis on INP, layout shift minimization, and scheduler yielding (`scheduler.yield`). Any MWG-driven performance change is measured like any other fleet change: baseline settled metric at publish time, followed by scheduled Day 14 / Day 28 / Day 56 re-measurements.
5. **Tooling & Install Route:**  
   The Antigravity plugin was installed in Antigravity by Jason (26 Nov 2026). Because plugin installations do not auto-update, CLI execution on build and server environments standardizes on `npx modern-web-guidance@latest` (auto-updating on invocation) to avoid stale guidance and keep rules synchronized with the latest web standards.

---

## 2. Recurring Monthly Fleet Check

- **Cadence:** **Monthly** (first Monday of each calendar month at `07:30 AEST` / Sunday `21:30 UTC`), timed immediately after SEO Dave's weekly crawl sweep.
- **Site List:** Rides the shared active keeper site list from [`../fleet-registry.json`](../fleet-registry.json) (same canonical site inventory as Dave's crawl and triage; `observeOnly` domains are excluded).
- **Findings Integration:**  
  Output is routed directly through the unified Bossman Brain findings system ([`../inbox/findings.json`](../inbox/findings.json)), assigned severity, owner, and scheduled Day 14/28 re-measurement—never dumped into an isolated report stream.
