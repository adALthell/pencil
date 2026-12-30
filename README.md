<!-- MODIFIED FOR PENCIL: documents Pencil changes, reused OpenUltron/OpenJarvis base, Agent Firewall coverage, and known limits. -->

# Pencil

**Pencil** is a local-first Windows voice assistant with a deterministic **Agent Firewall**, button-only approvals, a clean British female Edge neural voice, a brief royal-advisor persona, and an original **ivory and antique-gold** visual identity.

Built on **[OpenUltron](https://github.com/codeWithNitish01/OpenUltron)** and **[OpenJarvis](https://github.com/open-jarvis/OpenJarvis)** under the **Apache License 2.0** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

---

## Credits & License

- **[OpenUltron](https://github.com/codeWithNitish01/OpenUltron)** — Copyright 2026 Nitish (Apache-2.0)
- **[OpenJarvis](https://github.com/open-jarvis/OpenJarvis)** — Copyright The OpenJarvis Authors (Hazy Research & Scaling Intelligence Lab, Stanford University; Apache-2.0)
- Every upstream file modified for Pencil preserves its original copyright/license context and carries a `MODIFIED FOR PENCIL` notice.
- [LICENSE](LICENSE) and [NOTICE](NOTICE) are retained unmodified from upstream.
- **No Marvel or other franchise assets** are used in the Pencil HUD, single gold line centerpiece, tray icon, Pilot pill, or procedural floating orb.

---

## What Is Reused vs. What I Added

### Reused from OpenUltron / OpenJarvis
- Core Python backend, CLI, FastAPI server (`src/ultron/server/`), desktop launcher, tray app, `faster-whisper` offline wake/STT pipeline, `edge-tts` / Windows SAPI TTS pipeline, Pilot UI Automation cursor/control loop, `owner_lock`, secret redaction (`ultron_safety.py`), local Ollama fallback, and React/Vite HUD shell (`frontend/`).
- Upstream internal module names, API paths (`/v1/ultron/*`), env var names (`ULTRON_*`, `OPENJARVIS_*`), `Start Ultron.cmd` filename, and `docs/` are preserved for compatibility.

### Newly Added for Pencil
| File | Purpose |
|---|---|
| [src/ultron/server/agent_firewall.py](src/ultron/server/agent_firewall.py) | Deterministic zero-dependency Agent Firewall ported from `agent-firewall` (`path`, `url`, `secrets`, `injection`, `rules`), extended across all 49 Pencil/OpenUltron tools plus `forget_voice`, `restart`, and `send_email`. Includes thread-safe single-use button-only approval queue (`FirewallStore`, 180 s TTL, re-check before execution) and redacted audit log. |
| [frontend/src/components/PencilLine.tsx](frontend/src/components/PencilLine.tsx) | Original SVG centerpiece — one antique-gold line on an ivory halo: flat when idle, ripples when listening or speaking, loops into an infinity curve when thinking, and framed by a pulsing deep red ring (`#8b1e24`) on `BLOCK`. |
| [tests/test_pencil_wake.py](tests/test_pencil_wake.py) | Unit tests for the `"Wake up Pencil"` wake phrase, STT spellings, false-trigger rejections, prefix stripping, 20 s default follow-up, and legacy `8 s -> 20 s` migration. |
| [tests/test_agent_firewall.py](tests/test_agent_firewall.py) | Tests covering all ported firewall rules (path traversal, encoding, ADS, sensitive paths, SSRF, URL allowlist, secret/Base64/Luhn/OTP exfiltration, package/command injection, prompt injection) plus runtime enforcement (`ALLOW`/`BLOCK`/`ASK`, voice `"yes"` rejection, replay/expiry/recheck, instant commands, Pilot mode, untrusted email tainting). |

### Modified for Pencil (from upstream `af04aff`)
- **Stage 2 — Branding & Wake Phrase (`486047d`):**
  - [Start Ultron.cmd](Start%20Ultron.cmd), [src/ultron/launcher.py](src/ultron/launcher.py) (shortcut name `Pencil`), [src/ultron/first_run.py](src/ultron/first_run.py), [src/ultron/engine/openai_compat_engines.py](src/ultron/engine/openai_compat_engines.py), [frontend/index.html](frontend/index.html), [frontend/vite.config.ts](frontend/vite.config.ts) (PWA manifest), [frontend/src/components/UltronTour.tsx](frontend/src/components/UltronTour.tsx), [frontend/src/lib/handsFree.ts](frontend/src/lib/handsFree.ts) (`FOLLOW_UP_MS = 20_000`, `hasWakePhrase`, `stripWakePhrase`), [frontend/src/lib/echo.ts](frontend/src/lib/echo.ts), [frontend/src/lib/voiceCheck.ts](frontend/src/lib/voiceCheck.ts), and corresponding tests ([tests/test_launcher.py](tests/test_launcher.py), [tests/test_desktop_startup.py](tests/test_desktop_startup.py), [frontend/src/lib/handsFree.test.ts](frontend/src/lib/handsFree.test.ts), [frontend/src/lib/voiceCheck.test.ts](frontend/src/lib/voiceCheck.test.ts), [frontend/src/pages/UltronPage.noBrowserVoice.test.tsx](frontend/src/pages/UltronPage.noBrowserVoice.test.tsx)).
  - Wake phrase changed to **`"Wake up Pencil"`** (accepting minor Whisper spellings `pensil`, `pencile`, `pen sill`; rejecting bare `"Pencil"` or `"wake up cancel"`), with a **20-second follow-up window**.
- **Stage 3 — Agent Firewall (`e3b7e78`):**
  - [src/ultron/server/ultron_brain.py](src/ultron/server/ultron_brain.py): gates `_run_tool()`, instant commands (including `forget_voice` and `restart`), `_prefetch`, and Pilot actions; propagates untrusted taint across tool rounds after reading email/web/page data; refuses voice/text `"yes"` for button-only approvals; exposes `/v1/pencil/firewall/{pending,approve,deny,log,evaluate}` and adds `pending_approvals` to `/v1/ultron/events`.
  - [src/ultron/server/pilot_mode.py](src/ultron/server/pilot_mode.py): halts immediately on `BLOCKED:` or `AWAITING_APPROVAL:`.
  - [frontend/src/pages/UltronPage.tsx](frontend/src/pages/UltronPage.tsx): adds clickable **Approve / Deny** card displaying tool name, rule IDs, redacted args, and reason.
- **Stage 4 — Voice & Persona (`9727403`):**
  - [src/ultron/ultron_voice.py](src/ultron/ultron_voice.py) & [src/ultron/languages/en.json](src/ultron/languages/en.json): default Edge TTS voice set to **`en-GB-HollieNeural`** (the only `en-GB` female voice returned by `edge_tts.list_voices()` during development), pitch `+0Hz`, rate `-4%`, and metallic effect **off by default** (`ULTRON_FX=0`; set `ULTRON_FX=1` to re-enable).
  - [src/ultron/ultron_desktop.py](src/ultron/ultron_desktop.py), [src/ultron/server/ultron_brain.py](src/ultron/server/ultron_brain.py), [src/ultron/server/pilot_mode.py](src/ultron/server/pilot_mode.py), [frontend/src/pages/UltronPage.tsx](frontend/src/pages/UltronPage.tsx): royal advisor tone (brief, polite, poised); speaks **`"I will not allow that."`** on `BLOCK`.
  - Updated [tests/test_ultron_voice.py](tests/test_ultron_voice.py) and [tests/test_desktop_startup.py](tests/test_desktop_startup.py).
- **Stage 5 — Ivory & Antique-Gold Look (`30eb14f`):**
  - [frontend/src/pages/UltronPage.tsx](frontend/src/pages/UltronPage.tsx), [frontend/index.html](frontend/index.html), [frontend/vite.config.ts](frontend/vite.config.ts): ivory background (`#faf6ee`), antique-gold hairline panels (`#a67c2e`), serif headings (`Georgia` / `Palatino Linotype` / `Book Antiqua`), non-franchise accent palette, Sentinel humanoid iframe removed from the HUD, and deep-red `BLOCK` ring synced via `firewall` stream events and `blocked_at` in `/v1/ultron/events`.
  - [src/ultron/ultron_desktop.py](src/ultron/ultron_desktop.py): procedural PIL ivory-and-gold medallion orb (`orb_frames()` — flat/ripple/loop/deep-red ring; no longer loads `widget_orb/*.webp`), matching tray icon, serif `"PENCIL"` caption (`Georgia` bold), and `blocked` state.
  - [src/ultron/pilot_pill.py](src/ultron/pilot_pill.py): restyled to ivory, antique gold, serif `PENCIL`, and deep crimson on halt/block.
  - Updated [tests/test_desktop_widget_dpi.py](tests/test_desktop_widget_dpi.py) and [frontend/src/components/PhoneSettings.test.tsx](frontend/src/components/PhoneSettings.test.tsx).

---

## Agent Firewall Contract

| Decision | Behavior | Examples |
|---|---|---|
| **ALLOW** | Runs immediately without asking | Read-only status/weather/web search/memory recall/screen read, `media_control`, `set_brightness`, `open_app` (non-shell), allowlisted HTTPS GET (`api.github.com`, `registry.npmjs.org`, `pypi.org`), safe workspace reads |
| **ASK** | Never runs immediately; waits for clickable **Approve / Deny** button (voice/text `"yes"` is refused; single-use token, 180 s TTL, re-checked before execution) | `desktop_click`/`type`/`keys`/`scroll`/`drag`, `browser_click`/`type`/`key`/`devtools`, `close_app`, `clean_temp_files`, `set_startup_app`, `move_file`, `lock_pc`, `power`, `draft_email`/`send_email`, `forget`, `read_clipboard`, `forget_voice`, `restart`, shell app launches, unknown tools, unknown external domains |
| **BLOCK** | Never runs; logs redacted verdict; speaks **`"I will not allow that."`**; triggers deep-red ring on HUD and floating orb | Path traversal/escape, multi-encoded `%`, null/control bytes, NTFS ADS (`:`), Windows reserved device names, sensitive files (`.env`, `.ssh`, `cloud-keys.env`, `*.pem`/`*.key`, `.openjarvis`), SSRF/loopback/private/metadata URLs, bad schemes, embedded URL credentials, secrets/OTPs/Luhn cards (including Base64/URL-encoded), destructive commands, pipe-to-shell, prompt-injection taint on untrusted input |

### Uncovered Paths (Transparent Audit)
These paths are **not** routed through `ultron_brain._run_tool()` and therefore bypass `agent_firewall.py`:
1. Generic OpenJarvis server/agent routes outside `ultron_brain`: `/v1/agents/*`, `/v1/approvals/*` (`src/ultron/server/approval_routes.py`), and `ToolRegistry`-backed routes in `agent_manager_routes.py`, `api_routes.py`, `routes.py`, `connectors_router.py`, and `research_router.py`.
2. Direct HTTP/UI toggle endpoints: `POST /v1/ultron/pilot`, `POST /v1/ultron/vision`, `DELETE /v1/ultron/voice`, `POST /v1/ultron/tools`, `POST /v1/ultron/sentinel`, and the instant UI toggles `_pilot`, `_vision`, and `_voice_setup`.
3. Background morning brief in `src/ultron/server/assistant_tools.py` (calls `get_weather` and `check_email` directly as read-only fetches).
4. CLI commands (`ultron *`) and `src/ultron/server/screen_text.py` (local OCR subprocess).
5. `android/` and `desktop/src-tauri/` (left unchanged in this Windows PC pass).

---

## Setup & Run on Windows

Prerequisites: Windows 10/11, Python 3.11–3.13, [`uv`](https://docs.astral.sh/uv/), Node.js 22.22+, a microphone, and optionally [Ollama](https://ollama.com/download) for local inference.

```powershell
uv sync --locked --extra desktop --extra ultron-desktop --extra browser --extra dev
cd frontend
npm ci
npm run build
cd ..
```

Start Ollama (with a local model such as `ministral-3:3b` or `qwen3.5:2b`), configure `%USERPROFILE%\.openjarvis\cloud-keys.env` (never commit keys), and double-click **`Start Ultron.cmd`** (or run `.venv\Scripts\python.exe -m ultron.launcher`).

- HUD: `http://localhost:5173/ultron`
- API server: `http://127.0.0.1:8000`
- Wake phrase: **`"Wake up Pencil"`** (follow-ups accepted for ~20 s)
- For detailed upstream setup notes, see [docs/getting-started/voice-assistant.md](docs/getting-started/voice-assistant.md) and [SECURITY-ASSESSMENT.md](SECURITY-ASSESSMENT.md).

### Tests
```powershell
.venv\Scripts\python.exe -m pytest tests\test_pencil_wake.py tests\test_agent_firewall.py tests\test_ultron_voice.py tests\test_language_packs.py tests\test_desktop_widget_dpi.py tests\test_desktop_startup.py tests\test_launcher.py -q
.venv\Scripts\python.exe -m ultron.ultron_desktop --check
.venv\Scripts\python.exe -m ultron.pilot_pill
cd frontend && npm test -- --run src/lib/handsFree.test.ts src/lib/echo.test.ts src/lib/voiceCheck.test.ts src/components/UltronTour.test.tsx src/components/PhoneSettings.test.tsx src/pages/UltronPage.noBrowserVoice.test.tsx
```

---

## Known Limits
- **Edge TTS requires internet** for the British female voice (`en-GB-HollieNeural`); offline mode falls back to Windows SAPI voices. The available `en-GB` voice catalog can change over time (`ULTRON_VOICE` overrides it).
- **Live microphone wake accuracy** depends on room noise, microphone quality, accent, and Whisper `tiny.en`/`base.en` transcription; test in your actual environment.
- **No `kokoro` / `torch` extra installed** in the default minimal Windows command above — `edge-tts` + Windows SAPI handle speech cleanly without pulling PyTorch.
- **Legacy upstream files remain in the repo** (e.g., `src/ultron/widget_orb/*.webp`, `frontend/public/sentinel/`, `android/`, `desktop/src-tauri/`), though the Windows HUD and procedural floating orb no longer load `widget_orb/*.webp` or the Sentinel iframe.
- **Deterministic heuristic firewall:** regex/normalization-based rules catch common traversal, SSRF, secret, and injection patterns, not novel zero-day bypasses or arbitrary semantic misuse; see the **Uncovered Paths** list above.
- **Approval persistence:** pending firewall approvals and the in-memory firewall audit log reset when the server restarts (the redacted `actions` table persists in `ultron.db`).
- **Tauri desktop shell & Android APK** were not rebranded or restyled in this pass.
- **Development note:** AI coding tools assisted with implementation, refactoring, and testing.
