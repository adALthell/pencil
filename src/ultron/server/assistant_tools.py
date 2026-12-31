"""Ultron assistant tools: memory, reminders, calendar, morning brief, screen
reading, media/volume/brightness, files, clipboard, lock and power.

MODIFIED FOR PENCIL: exact Windows CoreAudio scalar volume control with read-back
via comtypes (IAudioEndpointVolume), replacing approximate key-tap steps.

Same interface as pc_control: TOOLS, NAMES, run(name, args, said) and
execute(action, args) for actions the user approved.

Safety (OWASP LLM01/LLM06, memory poisoning):
- Tools that store or read something personal (remember, reminders, clipboard,
  screen) only run when the user's own words ask for it (`said`), so text
  injected through a web page, email or calendar invite can't trigger them.
- Screen reading uses the LOCAL vision model only: screenshots never leave the PC.
- Files: only the user's own folders are searched, secret-looking files are
  never listed, only files from the last search can be opened, and opening a
  program/script or moving a file needs a yes.
- Power actions (sleep/restart/shut down) need a yes; lock does not.
"""

from __future__ import annotations

import base64
import ctypes
import io
import json
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import unicodedata
import webbrowser
from collections import deque
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import tomllib

from ultron import languages
from ultron.core.paths import get_config_dir
from ultron.core.utils import open_path
from ultron.first_run import ollama_host
from ultron.server.ultron_safety import _lock, db, looks_secret

logger = logging.getLogger(__name__)
# httpx logs every request URL at INFO; Telegram URLs contain the bot token.
logging.getLogger("httpx").setLevel(logging.WARNING)

LOCAL_URL = ollama_host()
VISION_MODEL = os.environ.get("ULTRON_VISION_MODEL", "qwen3.5:2b")
# Loading the model takes ~17-50 s; kept loaded it answers in ~5 s. It holds
# ~2.7 GB of the GPU's 4 GB while loaded. ponytail: "-1" (always loaded) by
# default; set ULTRON_VISION_KEEP=30m to free the GPU for games after 30 idle minutes.
VISION_KEEP: Any = os.environ.get("ULTRON_VISION_KEEP", "-1")
VISION_KEEP = (
    int(VISION_KEEP) if VISION_KEEP.lstrip("-").isdigit() else VISION_KEEP
)  # Ollama wants -1 as a number


def _fn(
    name: str,
    desc: str,
    props: dict[str, Any] | None = None,
    required: list[str] | None = None,
) -> dict:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": desc,
            "parameters": {
                "type": "object",
                "properties": props or {},
                **({"required": required} if required else {}),
            },
        },
    }


_S = {"type": "string"}
_I = {"type": "integer"}

TOOLS = [
    _fn(
        "remember",
        "Save a fact the user explicitly asked you to remember (e.g. 'remember I live in Pune').",
        {"fact": _S},
        ["fact"],
    ),
    _fn(
        "forget",
        "Delete a remembered fact the user asked you to forget.",
        {"fact": _S},
        ["fact"],
    ),
    _fn("recall", "List everything the user asked you to remember."),
    _fn(
        "set_reminder",
        "Set a reminder/alarm. Give 'at' as local 'YYYY-MM-DD HH:MM' OR 'in_minutes'.",
        {"text": _S, "at": _S, "in_minutes": _I},
        ["text"],
    ),
    _fn("list_reminders", "List upcoming reminders."),
    _fn(
        "cancel_reminder",
        "Cancel a reminder by its id or words.",
        {"id_or_text": _S},
        ["id_or_text"],
    ),
    _fn(
        "calendar_events",
        "The user's Google Calendar events for a day ('today', 'tomorrow' or YYYY-MM-DD).",
        {"day": _S, "days": _I},
    ),
    _fn(
        "add_calendar_event",
        "Add an event to the user's Google Calendar (opens it pre-filled; the user clicks Save). "
        "'start' is local 'YYYY-MM-DD HH:MM'.",
        {"title": _S, "start": _S, "minutes": _I},
        ["title", "start"],
    ),
    _fn(
        "morning_brief",
        "Everything for a morning brief: weather, unread mail, today's calendar, reminders and top news.",
        {
            "city": {
                "type": "string",
                "description": "User's home city if known from memory",
            }
        },
    ),
    _fn(
        "read_screen",
        "Look at the user's screen (local vision model, private) and answer a question about it. "
        "Set monitor only when the user names one: 1 = main screen, then 2, 3 for the "
        "others from left to right.",
        {"question": _S, "monitor": _I},
    ),
    _fn(
        "media_control",
        "Control music/video and volume: play_pause, next, previous, stop, mute, volume_up, "
        "volume_down, or set_volume with level 0-100. play_pause also pauses or resumes a "
        "video with sound in the user's browser (YouTube, a Facebook reel); a muted one "
        "needs its Unmute clicked first.",
        {"action": _S, "level": _I},
        ["action"],
    ),
    _fn(
        "play_song",
        "Search YouTube or YouTube Music for a song in plain code, open the watch page "
        "to start playback without Pilot clicking, and verify browser audio playback.",
        {
            "query": _S,
            "service": {"type": "string", "enum": ["youtube", "youtube_music"]},
        },
        ["query"],
    ),
    _fn(
        "calculate_in_calculator",
        "Enter a simple arithmetic expression (digits and + - * / only) into the focused "
        "Windows Calculator via UI Automation, press Equals, and read the result back. "
        "Refuses any other app or when Calculator is not focused.",
        {"expression": _S, "app": _S},
        ["expression"],
    ),
    _fn("set_brightness", "Set screen brightness 0-100.", {"level": _I}, ["level"]),
    _fn(
        "find_files",
        "Find files in the user's Desktop/Documents/Downloads/Pictures/Videos/Music, newest first. "
        "name = words in the file name (may be empty), kind = extension like pdf/jpg/docx, folder = e.g. Downloads.",
        {"name": _S, "kind": _S, "folder": _S},
    ),
    _fn(
        "open_file",
        "Open a file from the last find_files result by its number.",
        {"number": _I},
        ["number"],
    ),
    _fn(
        "move_file",
        "Move a file from the last find_files result into Desktop/Documents/Downloads/Pictures/Videos/Music "
        "(asks the user first).",
        {"number": _I, "to_folder": _S},
        ["number", "to_folder"],
    ),
    _fn(
        "read_clipboard",
        "Read the text the user copied (only when they ask about what they copied).",
    ),
    _fn("lock_pc", "Lock the PC now."),
    _fn(
        "power",
        "Sleep, restart or shut down the PC (asks the user first). Turning it off is "
        "'shut down', never 'sleep'.",
        {"action": {"type": "string", "enum": ["sleep", "restart", "shut down"]}},
        ["action"],
    ),
]
NAMES = {t["function"]["name"] for t in TOOLS}


def _asked(said: str, pattern: str) -> bool:
    return re.search(pattern, said or "", re.I) is not None


def _untrusted(source: str, data: Any) -> dict[str, Any]:
    return {"untrusted": source, "data": data}


# -- memory --------------------------------------------------------------------


def memory_facts(limit: int = 40) -> list[str]:
    with _lock, db() as con:
        return [
            r[0]
            for r in con.execute(
                "SELECT fact FROM memory ORDER BY id DESC LIMIT ?", (limit,)
            )
        ]


# Thai, Lao, Burmese, Khmer, Japanese and Chinese put no spaces between words.
_NO_SPACES = re.compile(
    "[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff]"
)


def _same_word(a: str, b: str) -> bool:
    """Whether two neighbouring characters belong to one word. Marks count, as
    Hindi vowel signs are marks (and not ``\\w``)."""
    return all(
        unicodedata.category(c)[0] in "LMN" and not _NO_SPACES.match(c) for c in (a, b)
    )


def _mentions(text: str, words: str) -> bool:
    """Whether *text* has *words* as whole words: "cat" is not in "medication"."""
    text, words = text.casefold(), words.casefold()
    at = text.find(words)
    while at >= 0:
        end = at + len(words)
        if not (at > 0 and _same_word(text[at - 1], words[0])) and not (
            end < len(text) and _same_word(words[-1], text[end])
        ):
            return True
        at = text.find(words, at + 1)
    return False


# -- reminders + events ----------------------------------------------------------
# Events (fired reminders, the morning brief) wait here until the HUD or the
# desktop app picks them up to speak them; Telegram gets them immediately.
_EVENTS: deque[dict[str, Any]] = deque(maxlen=50)
_HUD_LISTENING = {"at": 0.0}


def push_event(kind: str, text: str) -> None:
    _EVENTS.append({"kind": kind, "text": text, "ts": time.time()})
    remember_said(text)


# Everything Ultron said lately, from any app (desktop, HUD). With two apps on, each
# mic hears the other's voice; the server is the one place that knows all of it.
_SAID: deque[tuple[float, str]] = deque(maxlen=40)


def remember_said(text: str) -> None:
    if text.strip():
        _SAID.append((time.time(), text))


def is_own_echo(heard: str) -> bool:
    """Heard text that is Ultron's own words from the last 20 s coming back. An echo
    repeats them in order, so a heard word counts only inside a run of 3+ words Ultron
    also said in a row (first 4 letters is enough: recognizers mishear a little).
    Echo = 4+ words, 70% in such runs. The user reusing a few of its words is not."""
    h = re.findall(r"[a-z0-9']+", heard.lower())
    p = re.findall(
        r"[a-z0-9']+", " ".join(t for at, t in _SAID if time.time() - at < 20).lower()
    )
    if len(h) < 4:
        return False

    def same(a: str, b: str) -> bool:
        return a == b or (len(a) >= 4 and b.startswith(a[:4]))

    cut = [False] * len(h)
    for i in range(len(h)):
        for j in range(len(p)):
            k = 0
            while i + k < len(h) and j + k < len(p) and same(h[i + k], p[j + k]):
                k += 1
            if k >= 3:
                cut[i : i + k] = [True] * k
    return sum(cut) >= 0.7 * len(h)


def pop_events() -> list[dict[str, Any]]:
    out = []
    while _EVENTS:
        out.append(_EVENTS.popleft())
    return out


def _parse_when(at: str | None, in_minutes: Any) -> datetime | None:
    raw = str(at or "").strip().replace("T", " ")
    if in_minutes not in (None, ""):
        try:
            minutes = float(in_minutes)
        except (TypeError, ValueError):
            return None
        # Some models fill in both; a 0 next to a time only means "not used".
        if minutes or not raw:
            return datetime.now() + timedelta(minutes=minutes)
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S", "%H:%M"):
        try:
            when = datetime.strptime(raw[:19], fmt)
        except ValueError:
            continue
        if fmt == "%H:%M":
            when = datetime.combine(date.today(), when.time())
            if when < datetime.now():
                when += timedelta(days=1)
        return when
    return None


def _nice(dt: datetime) -> str:
    day = (
        "today"
        if dt.date() == date.today()
        else "tomorrow"
        if dt.date() == date.today() + timedelta(1)
        else f"{dt:%a %d %b}"
    )
    return f"{dt:%I:%M %p}".lstrip("0") + f" {day}"


def _telegram(text: str) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    try:
        cfg = tomllib.loads(
            (get_config_dir() / "config.toml").read_text(encoding="utf-8")
        )
        chats = str(
            cfg.get("channel", {}).get("telegram", {}).get("allowed_chat_ids", "")
        )
    except Exception:
        chats = ""
    if not token:
        return
    for chat in filter(None, (c.strip() for c in chats.split(","))):
        try:
            httpx.post(
                f"https://api.telegram.org/bot{token}/sendMessage",
                json={"chat_id": chat, "text": text},
                timeout=15,
            )
        except Exception as exc:  # never log the URL: it contains the token
            logger.warning("Telegram notify failed: %s", type(exc).__name__)


def _kv(key: str, value: str | None = None) -> str | None:
    with _lock, db() as con:
        if value is not None:
            con.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, value))
            return value
        row = con.execute("SELECT v FROM kv WHERE k=?", (key,)).fetchone()
        return row[0] if row else None


def _scheduler() -> None:
    """Fire due reminders and the daily morning brief (checked every 15 s)."""
    brief_at = os.environ.get("ULTRON_BRIEF_TIME", "08:00")
    while True:
        try:
            with _lock, db() as con:
                due = con.execute(
                    "SELECT id, text FROM reminders WHERE done=0 AND due<=?",
                    (time.time(),),
                ).fetchall()
                con.executemany(
                    "UPDATE reminders SET done=1 WHERE id=?", [(r[0],) for r in due]
                )
            for _id, text in due:
                push_event("reminder", f"Reminder: {text}")
                _telegram(f"⏰ Reminder: {text}")
            now = datetime.now()
            today = now.strftime("%Y-%m-%d")
            # ponytail: one brief per day, between the set time and noon (PC may boot late).
            if (
                brief_at
                and f"{now:%H:%M}" >= brief_at
                and now.hour < 12
                and _kv("brief_sent") != today
            ):
                _kv("brief_sent", today)
                from ultron.server import ultron_brain

                text, _ = ultron_brain.reply(
                    "brief", [{"role": "user", "content": "Give me my morning brief."}]
                )
                text = ultron_brain.persona(text)
                push_event("brief", text)
                _telegram(f"☀️ {text}")
        except Exception:
            logger.warning("Ultron scheduler error", exc_info=True)
        time.sleep(15)


def _warm_vision() -> None:
    """Load the local model now so the first screen read (and cloud fallback) is fast."""
    try:
        httpx.post(
            f"{LOCAL_URL}/api/generate",
            json={
                "model": VISION_MODEL,
                "keep_alive": VISION_KEEP,
                "options": {
                    "num_ctx": 8192,
                    "num_gpu": int(os.environ.get("ULTRON_NUM_GPU", "999")),
                },
            },
            timeout=180,
        )
    except Exception as exc:
        logger.warning("Couldn't preload %s: %s", VISION_MODEL, exc)


def start() -> None:
    threading.Thread(target=_scheduler, name="ultron-scheduler", daemon=True).start()
    threading.Thread(
        target=_warm_vision, name="ultron-warm-vision", daemon=True
    ).start()


# -- calendar ---------------------------------------------------------------------
_CAL_CACHE: dict[str, Any] = {"at": 0.0, "cal": None}


def _calendar() -> Any:
    import icalendar

    url = os.environ.get("GOOGLE_CALENDAR_ICS", "").strip()
    if not url.startswith("https://"):
        raise RuntimeError(
            "Calendar isn't connected yet: add GOOGLE_CALENDAR_ICS (the secret iCal address) to cloud-keys.env"
        )
    if time.time() - _CAL_CACHE["at"] > 300:
        r = httpx.get(url, timeout=20, follow_redirects=True)
        r.raise_for_status()
        _CAL_CACHE.update(at=time.time(), cal=icalendar.Calendar.from_ical(r.content))
    return _CAL_CACHE["cal"]


def _day(raw: str | None) -> date:
    raw = (raw or "today").strip().lower()
    if raw == "tomorrow":
        return date.today() + timedelta(days=1)
    if raw == "yesterday":
        return date.today() - timedelta(days=1)
    try:
        return date.fromisoformat(raw)
    except ValueError:
        return date.today()


def calendar_events(day: str | None = "today", days: int = 1) -> list[dict[str, str]]:
    import recurring_ical_events

    start = datetime.combine(_day(day), datetime.min.time()).astimezone()
    end = start + timedelta(days=max(1, min(int(days or 1), 7)))
    out = []
    for ev in recurring_ical_events.of(_calendar()).between(start, end):
        s = ev.get("DTSTART").dt
        all_day = not isinstance(s, datetime)
        when = s if all_day else s.astimezone()
        out.append(
            {
                "title": str(ev.get("SUMMARY", "(no title)"))[:120],
                "when": f"{when:%a %d %b}" + ("" if all_day else f" {when:%I:%M %p}"),
                "location": str(ev.get("LOCATION", ""))[:80],
                "_sort": str(when),
            }
        )
    out.sort(key=lambda e: e.pop("_sort"))
    return out


# -- screen ------------------------------------------------------------------------


def _monitors() -> list[tuple[int, int, int, int]]:
    """Each monitor's box on the desktop: the main one first, then left to right."""
    from ctypes import wintypes

    boxes: list[tuple[int, int, int, int]] = []

    @ctypes.WINFUNCTYPE(
        wintypes.BOOL,
        wintypes.HMONITOR,
        wintypes.HDC,
        ctypes.POINTER(wintypes.RECT),
        wintypes.LPARAM,
    )
    def add(_monitor, _dc, rect, _data):
        r = rect.contents
        boxes.append((r.left, r.top, r.right, r.bottom))
        return True

    user32 = ctypes.windll.user32
    aware = user32.SetThreadDpiAwarenessContext
    aware.argtypes, aware.restype = [ctypes.c_void_p], ctypes.c_void_p
    # real pixels, as ImageGrab uses; a scaled screen would give a wrong box otherwise
    before = aware(ctypes.c_void_p(-4))
    try:
        user32.EnumDisplayMonitors(None, None, add, 0)
    finally:
        aware(before)
    # Windows puts the main monitor's corner at 0, 0
    return sorted(boxes, key=lambda b: (b[:2] != (0, 0), b))


def read_screen(question: str, monitor: int = 0) -> str:
    from PIL import ImageGrab

    if monitor:
        boxes = _monitors()
        if not 1 <= monitor <= len(boxes):
            return f"There is no monitor {monitor}; {len(boxes)} connected."
        img = ImageGrab.grab(bbox=boxes[monitor - 1], all_screens=True)
    else:
        img = ImageGrab.grab()
    # ponytail: 896 px reads ~5 s warm on a GTX 1650 (1280 px: ~9 s); first use adds model load time.
    img.thumbnail((896, 896))
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "JPEG", quality=70)
    r = httpx.post(
        f"{LOCAL_URL}/api/chat",
        timeout=180,
        json={
            "model": VISION_MODEL,
            "stream": False,
            "think": False,
            "keep_alive": VISION_KEEP,
            "options": {
                "num_ctx": 8192,
                "num_gpu": int(os.environ.get("ULTRON_NUM_GPU", "999")),
            },
            "messages": [
                {
                    "role": "user",
                    "content": (question or "Describe what is on this screen.")
                    + " Answer briefly in plain English.",
                    "images": [base64.b64encode(buf.getvalue()).decode()],
                }
            ],
        },
    )
    r.raise_for_status()
    return (r.json().get("message", {}).get("content") or "").strip()


# -- media / input -------------------------------------------------------------------
_VK = {
    "play_pause": 0xB3,
    "next": 0xB0,
    "previous": 0xB1,
    "stop": 0xB2,
    "mute": 0xAD,
    "volume_down": 0xAE,
    "volume_up": 0xAF,
}


def _audio_endpoint():
    """Return Windows CoreAudio IAudioEndpointVolume interface for default speakers."""
    import comtypes
    from comtypes import COMMETHOD, GUID, HRESULT, IUnknown
    from ctypes import POINTER, byref, c_bool, c_float, c_int, c_uint, c_void_p

    clsctx_all = 23
    clsid_enum = GUID("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
    iid_vol = GUID("{5CDF2C82-841E-4546-9722-0CF74078229A}")

    class IAudioEndpointVolume(IUnknown):  # noqa: N801
        _iid_ = iid_vol
        _methods_ = [
            COMMETHOD([], HRESULT, "RegisterControlChangeNotify", (["in"], c_void_p, "pNotify")),
            COMMETHOD([], HRESULT, "UnregisterControlChangeNotify", (["in"], c_void_p, "pNotify")),
            COMMETHOD([], HRESULT, "GetChannelCount", (["out"], POINTER(c_uint), "pnChannelCount")),
            COMMETHOD([], HRESULT, "SetMasterVolumeLevel", (["in"], c_float, "fLevelDB"), (["in"], POINTER(GUID), "pguidEventContext")),
            COMMETHOD([], HRESULT, "SetMasterVolumeLevelScalar", (["in"], c_float, "fLevel"), (["in"], POINTER(GUID), "pguidEventContext")),
            COMMETHOD([], HRESULT, "GetMasterVolumeLevel", (["out"], POINTER(c_float), "pfLevelDB")),
            COMMETHOD([], HRESULT, "GetMasterVolumeLevelScalar", (["out"], POINTER(c_float), "pfLevel")),
            COMMETHOD([], HRESULT, "SetChannelVolumeLevel", (["in"], c_uint, "nChannel"), (["in"], c_float, "fLevelDB"), (["in"], POINTER(GUID), "pguidEventContext")),
            COMMETHOD([], HRESULT, "SetChannelVolumeLevelScalar", (["in"], c_uint, "nChannel"), (["in"], c_float, "fLevel"), (["in"], POINTER(GUID), "pguidEventContext")),
            COMMETHOD([], HRESULT, "GetChannelVolumeLevel", (["in"], c_uint, "nChannel"), (["out"], POINTER(c_float), "pfLevelDB")),
            COMMETHOD([], HRESULT, "GetChannelVolumeLevelScalar", (["in"], c_uint, "nChannel"), (["out"], POINTER(c_float), "pfLevel")),
            COMMETHOD([], HRESULT, "SetMute", (["in"], c_bool, "bMute"), (["in"], POINTER(GUID), "pguidEventContext")),
            COMMETHOD([], HRESULT, "GetMute", (["out"], POINTER(c_bool), "pbMute")),
        ]

    class IMMDevice(IUnknown):  # noqa: N801
        _iid_ = GUID("{D666063F-1587-4E43-81F1-B948E807363F}")
        _methods_ = [
            COMMETHOD([], HRESULT, "Activate", (["in"], POINTER(GUID), "iid"), (["in"], c_uint, "dwClsCtx"), (["in"], c_void_p, "pActivationParams"), (["out"], POINTER(POINTER(IUnknown)), "ppInterface")),
        ]

    class IMMDeviceEnumerator(IUnknown):  # noqa: N801
        _iid_ = GUID("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
        _methods_ = [
            COMMETHOD([], HRESULT, "EnumAudioEndpoints", (["in"], c_int, "dataFlow"), (["in"], c_uint, "dwStateMask"), (["out"], POINTER(c_void_p), "ppDevices")),
            COMMETHOD([], HRESULT, "GetDefaultAudioEndpoint", (["in"], c_int, "dataFlow"), (["in"], c_int, "role"), (["out"], POINTER(POINTER(IMMDevice)), "ppEndpoint")),
        ]

    try:
        comtypes.CoInitialize()
    except OSError:
        pass  # Already initialized on this thread with a compatible apartment.
    enumerator = comtypes.CoCreateInstance(clsid_enum, IMMDeviceEnumerator, clsctx_all)
    device = enumerator.GetDefaultAudioEndpoint(0, 1)
    unk = device.Activate(byref(iid_vol), clsctx_all, None)
    return unk.QueryInterface(IAudioEndpointVolume)


def get_system_volume() -> tuple[int, bool]:
    """Read real Windows master volume (0-100) and mute flag via CoreAudio."""
    vol = _audio_endpoint()
    return round(float(vol.GetMasterVolumeLevelScalar()) * 100), bool(vol.GetMute())


def set_system_volume(level: int) -> tuple[int, bool]:
    """Set exact Windows master volume (0-100) and read the real value back."""
    target = max(0, min(int(level), 100))
    vol = _audio_endpoint()
    vol.SetMasterVolumeLevelScalar(target / 100.0, None)
    return round(float(vol.GetMasterVolumeLevelScalar()) * 100), bool(vol.GetMute())


def set_system_mute(muted: bool | None = None) -> tuple[int, bool]:
    """Toggle or set mute state via CoreAudio and read back the real state."""
    vol = _audio_endpoint()
    target = (not bool(vol.GetMute())) if muted is None else bool(muted)
    vol.SetMute(target, None)
    return round(float(vol.GetMasterVolumeLevelScalar()) * 100), bool(vol.GetMute())


def _format_volume(actual: int, muted: bool) -> str:
    return f"Volume is now {actual}% (currently muted)." if muted else f"Volume is now {actual}%."


_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_SONG_STOPWORDS = frozenset(
    {"the", "song", "track", "music", "video", "official", "audio", "lyrics", "play", "on", "in", "by", "youtube"}
)
_BROWSER_EXES = frozenset(
    {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe"}
)
PLAYBACK_VERIFY_S = 8.0
AUDIO_PEAK_THRESHOLD = 0.002


def _search_youtube_video(query: str) -> tuple[str, str] | None:
    """Resolve *query* to (video_id, title) from YouTube search HTML."""
    q = " ".join((query or "").split())
    if not q:
        return None
    search_q = q if re.search(r"\b(song|track|music|official|audio|lyrics|by)\b", q, re.I) else f"{q} song"
    encoded = quote(search_q, safe="")
    r = httpx.get(
        f"https://www.youtube.com/results?search_query={encoded}",
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
        timeout=6.0,
        follow_redirects=True,
    )
    r.raise_for_status()
    html = r.text
    candidates: list[tuple[str, str]] = []
    m_data = re.search(r"var ytInitialData = (\{.*?\});</script>", html, re.S)
    if m_data:
        try:
            data = json.loads(m_data.group(1))
            sections = (
                data.get("contents", {})
                .get("twoColumnSearchResultsRenderer", {})
                .get("primaryContents", {})
                .get("sectionListRenderer", {})
                .get("contents", [])
            )
            for sec in sections:
                for item in sec.get("itemSectionRenderer", {}).get("contents", []):
                    vr = item.get("videoRenderer")
                    if not isinstance(vr, dict):
                        continue
                    vid = str(vr.get("videoId") or "")
                    if not _VIDEO_ID_RE.match(vid):
                        continue
                    title = "".join(
                        str(run.get("text", ""))
                        for run in (vr.get("title", {}) or {}).get("runs", [])
                    ).strip()
                    candidates.append((vid, title or q))
                    if len(candidates) >= 8:
                        break
                if len(candidates) >= 8:
                    break
        except ValueError:
            pass
    if not candidates:
        m_re = re.search(
            r'"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})".*?"title":\{"runs":\[\{"text":"([^"]+)"',
            html,
        )
        if m_re and _VIDEO_ID_RE.match(m_re.group(1)):
            candidates.append((m_re.group(1), m_re.group(2)))
    if not candidates:
        return None
    q_tokens = _song_tokens(q)
    if q_tokens:
        for vid, title in candidates:
            t_tokens = _song_tokens(title)
            if q_tokens & t_tokens:
                return vid, title
    return candidates[0]


def _song_tokens(text: str) -> set[str]:
    return {
        w
        for w in re.findall(r"[a-z0-9]{2,}", (text or "").casefold())
        if w not in _SONG_STOPWORDS
    }


def _open_url_in_browser(url: str) -> bool:
    if not url.startswith(("https://www.youtube.com/", "https://music.youtube.com/")):
        return False
    return bool(webbrowser.open(url, new=2))


def _browser_window_titles() -> list[str]:
    """Return visible top-level window titles owned by browser processes (Windows)."""
    if os.name != "nt":
        return []
    try:
        import psutil
        from ctypes import WINFUNCTYPE, byref, c_bool, c_int, c_ulong, c_void_p, create_unicode_buffer

        user32 = ctypes.windll.user32
        titles: list[str] = []

        @WINFUNCTYPE(c_bool, c_void_p, c_void_p)
        def _cb(hwnd: Any, _lparam: Any) -> bool:
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length <= 0:
                return True
            pid = c_ulong(0)
            user32.GetWindowThreadProcessId(hwnd, byref(pid))
            if not pid.value:
                return True
            try:
                pname = psutil.Process(int(pid.value)).name().casefold()
            except Exception:
                return True
            if pname not in _BROWSER_EXES:
                return True
            buf = create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            if buf.value.strip():
                titles.append(buf.value.strip())
            return True

        user32.EnumWindows(_cb, 0)
        return titles
    except Exception:
        return []


def _browser_audio_playing() -> bool:
    """Return True if a browser CoreAudio session is active and outputting audio."""
    if os.name != "nt":
        return False
    try:
        import comtypes
        import psutil
        from comtypes import COMMETHOD, GUID, HRESULT, IUnknown
        from ctypes import POINTER, byref, c_bool, c_float, c_int, c_uint, c_ulong, c_void_p, c_wchar_p

        clsctx_all = 23
        clsid_enum = GUID("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
        iid_mgr2 = GUID("{77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F}")
        iid_meter = GUID("{C02216F6-8C67-4B5B-9D00-D008E73E0064}")

        class IAudioMeterInformation(IUnknown):  # noqa: N801
            _iid_ = iid_meter
            _methods_ = [
                COMMETHOD([], HRESULT, "GetPeakValue", (["out"], POINTER(c_float), "pfPeak")),
            ]

        class IAudioSessionControl(IUnknown):  # noqa: N801
            _iid_ = GUID("{F4B1A599-7266-4319-A8CA-E70ACB11E8CD}")
            _methods_ = [
                COMMETHOD([], HRESULT, "GetState", (["out"], POINTER(c_int), "pRetVal")),
                COMMETHOD([], HRESULT, "GetDisplayName", (["out"], POINTER(c_wchar_p), "pRetVal")),
                COMMETHOD([], HRESULT, "SetDisplayName", (["in"], c_wchar_p, "Value"), (["in"], POINTER(GUID), "EventContext")),
                COMMETHOD([], HRESULT, "GetIconPath", (["out"], POINTER(c_wchar_p), "pRetVal")),
                COMMETHOD([], HRESULT, "SetIconPath", (["in"], c_wchar_p, "Value"), (["in"], POINTER(GUID), "EventContext")),
                COMMETHOD([], HRESULT, "GetGroupingParam", (["out"], POINTER(GUID), "pRetVal")),
                COMMETHOD([], HRESULT, "SetGroupingParam", (["in"], POINTER(GUID), "Override"), (["in"], POINTER(GUID), "EventContext")),
                COMMETHOD([], HRESULT, "RegisterAudioSessionNotification", (["in"], c_void_p, "NewNotifications")),
                COMMETHOD([], HRESULT, "UnregisterAudioSessionNotification", (["in"], c_void_p, "NewNotifications")),
            ]

        class IAudioSessionControl2(IAudioSessionControl):  # noqa: N801
            _iid_ = GUID("{BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D}")
            _methods_ = [
                COMMETHOD([], HRESULT, "GetSessionIdentifier", (["out"], POINTER(c_wchar_p), "pRetVal")),
                COMMETHOD([], HRESULT, "GetSessionInstanceIdentifier", (["out"], POINTER(c_wchar_p), "pRetVal")),
                COMMETHOD([], HRESULT, "GetProcessId", (["out"], POINTER(c_ulong), "pRetVal")),
                COMMETHOD([], HRESULT, "IsSystemSoundsSession"),
                COMMETHOD([], HRESULT, "SetDuckingPreference", (["in"], c_bool, "optOut")),
            ]

        class IAudioSessionEnumerator(IUnknown):  # noqa: N801
            _iid_ = GUID("{E2F5BB11-0570-40CA-ACDD-3AA01277DEE8}")
            _methods_ = [
                COMMETHOD([], HRESULT, "GetCount", (["out"], POINTER(c_int), "SessionCount")),
                COMMETHOD([], HRESULT, "GetSession", (["in"], c_int, "SessionCount"), (["out"], POINTER(POINTER(IAudioSessionControl)), "Session")),
            ]

        class IAudioSessionManager2(IUnknown):  # noqa: N801
            _iid_ = iid_mgr2
            _methods_ = [
                COMMETHOD([], HRESULT, "GetAudioSessionControl", (["in"], POINTER(GUID), "AudioSessionGuid"), (["in"], c_uint, "StreamFlags"), (["out"], POINTER(POINTER(IAudioSessionControl)), "SessionControl")),
                COMMETHOD([], HRESULT, "GetSimpleAudioVolume", (["in"], POINTER(GUID), "AudioSessionGuid"), (["in"], c_uint, "StreamFlags"), (["out"], POINTER(c_void_p), "AudioVolume")),
                COMMETHOD([], HRESULT, "GetSessionEnumerator", (["out"], POINTER(POINTER(IAudioSessionEnumerator)), "SessionEnum")),
            ]

        class IMMDevice(IUnknown):  # noqa: N801
            _iid_ = GUID("{D666063F-1587-4E43-81F1-B948E807363F}")
            _methods_ = [
                COMMETHOD([], HRESULT, "Activate", (["in"], POINTER(GUID), "iid"), (["in"], c_uint, "dwClsCtx"), (["in"], c_void_p, "pActivationParams"), (["out"], POINTER(POINTER(IUnknown)), "ppInterface")),
            ]

        class IMMDeviceEnumerator(IUnknown):  # noqa: N801
            _iid_ = GUID("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
            _methods_ = [
                COMMETHOD([], HRESULT, "EnumAudioEndpoints", (["in"], c_int, "dataFlow"), (["in"], c_uint, "dwStateMask"), (["out"], POINTER(c_void_p), "ppDevices")),
                COMMETHOD([], HRESULT, "GetDefaultAudioEndpoint", (["in"], c_int, "dataFlow"), (["in"], c_int, "role"), (["out"], POINTER(POINTER(IMMDevice)), "ppEndpoint")),
            ]

        try:
            comtypes.CoInitialize()
        except OSError:
            pass
        enumerator = comtypes.CoCreateInstance(clsid_enum, IMMDeviceEnumerator, clsctx_all)
        device = enumerator.GetDefaultAudioEndpoint(0, 1)
        mgr = device.Activate(byref(iid_mgr2), clsctx_all, None).QueryInterface(IAudioSessionManager2)
        sess_enum = mgr.GetSessionEnumerator()
        count = int(sess_enum.GetCount())
        for i in range(count):
            ctrl = sess_enum.GetSession(i)
            if int(ctrl.GetState()) != 1:
                continue
            ctrl2 = ctrl.QueryInterface(IAudioSessionControl2)
            pid = int(ctrl2.GetProcessId())
            if pid <= 0:
                continue
            try:
                pname = psutil.Process(pid).name().casefold()
            except Exception:
                continue
            if pname not in _BROWSER_EXES:
                continue
            peak = float(ctrl.QueryInterface(IAudioMeterInformation).GetPeakValue())
            if peak > AUDIO_PEAK_THRESHOLD:
                return True
        return False
    except Exception:
        return False


def _title_matches_song(titles: list[str], video_title: str, query: str) -> bool:
    q_toks = _song_tokens(query)
    v_toks = _song_tokens(video_title)
    for raw in titles:
        low = raw.casefold()
        if "youtube" not in low:
            continue
        t_toks = _song_tokens(raw)
        if q_toks and (len(q_toks & t_toks) >= min(2, len(q_toks))):
            return True
        if v_toks and (len(v_toks & t_toks) >= min(2, len(v_toks))):
            return True
    return False


def _verify_playback(
    video_title: str,
    query: str,
    *,
    timeout_s: float = PLAYBACK_VERIFY_S,
    poll_s: float = 0.5,
) -> tuple[bool, bool]:
    """Poll until both YouTube window title and active browser audio confirm playback."""
    deadline = time.monotonic() + timeout_s
    title_ok = audio_ok = False
    while True:
        titles = _browser_window_titles()
        title_ok = title_ok or _title_matches_song(titles, video_title, query)
        audio_ok = audio_ok or _browser_audio_playing()
        if title_ok and audio_ok:
            return True, True
        if time.monotonic() >= deadline:
            return title_ok, audio_ok
        time.sleep(poll_s)


_CALC_EXPR_RE = re.compile(r"^[ \t]*\d+(?:[ \t]*[+\-*/][ \t]*\d+)*[ \t]*$")
_CALC_MAX_LEN = 64
_CALC_BUTTON_IDS = {
    "0": "num0Button",
    "1": "num1Button",
    "2": "num2Button",
    "3": "num3Button",
    "4": "num4Button",
    "5": "num5Button",
    "6": "num6Button",
    "7": "num7Button",
    "8": "num8Button",
    "9": "num9Button",
    "+": "plusButton",
    "-": "minusButton",
    "*": "multiplyButton",
    "/": "divideButton",
}


def validate_calc_expression(expr: str) -> str | None:
    """Return compact digits/+ - * / expression if strictly valid, else None."""
    raw = str(expr or "")
    if not raw.strip() or len(raw) > _CALC_MAX_LEN:
        return None
    if not _CALC_EXPR_RE.fullmatch(raw):
        return None
    compact = re.sub(r"\s+", "", raw)
    return compact if 1 <= len(compact) <= _CALC_MAX_LEN else None


def _pretty_calc_expr(compact: str) -> str:
    return re.sub(r"([+\-*/])", r" \1 ", compact)


def _norm_displayed_expr(raw: str) -> str:
    s = re.sub(r"^\s*expression is\s*", "", raw or "", flags=re.I).strip()
    s = s.replace("\u00d7", "*").replace("×", "*").replace("\u00f7", "/").replace("÷", "/")
    s = s.replace("\u2212", "-").replace("−", "-").replace("–", "-")
    return re.sub(r"\s+", "", s)


def _foreground_window_info() -> tuple[int, str, str]:
    """Return (hwnd, title, proc_name_lower) for the OS foreground window."""
    if os.name != "nt":
        return 0, "", ""
    try:
        import psutil
        from ctypes import byref, c_ulong, create_unicode_buffer

        user32 = ctypes.windll.user32
        hwnd = int(user32.GetForegroundWindow() or 0)
        if not hwnd:
            return 0, "", ""
        length = int(user32.GetWindowTextLengthW(hwnd))
        buf = create_unicode_buffer(max(1, length + 1))
        user32.GetWindowTextW(hwnd, buf, max(1, length + 1))
        title = buf.value.strip()
        pid = c_ulong(0)
        user32.GetWindowThreadProcessId(hwnd, byref(pid))
        pname = ""
        if pid.value:
            try:
                pname = psutil.Process(int(pid.value)).name().casefold()
            except Exception:
                pname = ""
        return hwnd, title, pname
    except Exception:
        return 0, "", ""


def is_calculator_focused() -> bool:
    """Return True strictly when Windows Calculator is the focused foreground window."""
    hwnd, title, pname = _foreground_window_info()
    if not hwnd or title.casefold() != "calculator":
        return False
    if pname == "calculatorapp.exe":
        return True
    if pname == "applicationframehost.exe":
        try:
            import uiautomation as auto

            win = auto.ControlFromHandle(hwnd)
            for ctrl, _ in auto.WalkControl(win, maxDepth=8):
                if (ctrl.AutomationId or "") == "CalculatorResults":
                    return True
                if (ctrl.ClassName or "") == "Windows.UI.Core.CoreWindow" and (
                    ctrl.Name or ""
                ).casefold() == "calculator":
                    return True
        except Exception:
            return False
    return False


def ensure_calculator_focused(*, timeout_s: float = 4.0, poll_s: float = 0.15) -> bool:
    """Wait for Windows Calculator, focus it, and verify OS foreground focus."""
    from ultron.server import desktop_control

    deadline = time.monotonic() + timeout_s
    while True:
        if is_calculator_focused():
            return True
        try:
            hwnd = desktop_control.app_window("Calculator")
            if hwnd:
                desktop_control.focus(hwnd)
        except Exception:
            pass
        if is_calculator_focused():
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(poll_s)


def _calculator_controls() -> tuple[dict[str, Any], Any, Any]:
    """Return (button_controls_by_aid, expression_ctrl, results_ctrl) from Calculator."""
    import uiautomation as auto
    from ultron.server import desktop_control

    hwnd = desktop_control.app_window("Calculator")
    if not hwnd:
        hwnd, title, _ = _foreground_window_info()
        if not hwnd or title.casefold() != "calculator":
            return {}, None, None
    win = auto.ControlFromHandle(hwnd)
    wanted = set(_CALC_BUTTON_IDS.values()) | {"clearButton", "equalButton"}
    buttons: dict[str, Any] = {}
    expr_ctrl = results_ctrl = None
    for ctrl, _ in auto.WalkControl(win, maxDepth=14):
        aid = ctrl.AutomationId or ""
        if aid == "CalculatorResults":
            results_ctrl = ctrl
        elif aid == "CalculatorExpression":
            expr_ctrl = ctrl
        elif aid in wanted:
            buttons[aid] = ctrl
    return buttons, expr_ctrl, results_ctrl


def calculate_in_calculator(expression: str, app: str = "Calculator") -> str:
    """Enter digits/+ - * / in focused Windows Calculator via UIA and read back the result."""
    if str(app or "").strip().casefold() != "calculator":
        return "Stopped: calculate_in_calculator only works with Windows Calculator."
    compact = validate_calc_expression(expression)
    if compact is None:
        return "Stopped: only digits and + - * / are allowed in Calculator."
    if not is_calculator_focused():
        return "Stopped: Calculator is not the focused window."

    buttons, expr_ctrl, results_ctrl = _calculator_controls()
    required_ids = {"clearButton", "equalButton"} | {_CALC_BUTTON_IDS[ch] for ch in compact}
    missing = sorted(required_ids - set(buttons))
    if missing or results_ctrl is None:
        return "I could not locate Calculator's buttons and display, so I could not verify the result."

    def _press(aid: str) -> bool:
        if not is_calculator_focused():
            return False
        buttons[aid].GetInvokePattern().Invoke()
        time.sleep(0.05)
        return True

    try:
        for aid in ["clearButton", *(_CALC_BUTTON_IDS[ch] for ch in compact), "equalButton"]:
            if not _press(aid):
                return "Stopped: Calculator lost focus before finishing."
        time.sleep(0.1)
        if not is_calculator_focused():
            return "Stopped: Calculator lost focus before I could verify the result."
        raw_expr = str(expr_ctrl.Name or "") if expr_ctrl is not None else ""
        raw_res = str(results_ctrl.Name or "")
    except Exception as exc:
        return f"I could not complete or read back the calculation in Calculator: {exc}"

    norm_expr = _norm_displayed_expr(raw_expr)
    result_text = re.sub(r"^\s*display is\s*", "", raw_res, flags=re.I).strip()
    if not result_text:
        return "I pressed equals in Calculator, but could not read back a result."
    expected_expr = f"{compact}="
    # Verify Calculator actually evaluated our expression (no stale display).
    # In Standard mode, chained ops like 7+5+3 display as the folded tail "12+3=".
    ops = list(re.finditer(r"[+\-*/]", compact))
    chain_ok = False
    if len(ops) >= 2:
        last_op = ops[-1].group(0)
        last_num = compact[ops[-1].end() :]
        chain_ok = bool(
            re.fullmatch(
                rf"-?\d+(?:\.\d+)?{re.escape(last_op)}{re.escape(last_num)}=",
                norm_expr,
            )
        )
    if expr_ctrl is not None and norm_expr != expected_expr and not chain_ok:
        return (
            f'I entered "{_pretty_calc_expr(compact)}" in Calculator, '
            f'but could not verify it evaluated that expression (expression read "{raw_expr.strip()}").'
        )
    return f"Calculator shows {result_text} for {_pretty_calc_expr(compact)}."


def play_song(query: str, service: str = "youtube") -> str:
    """Search, open, and verify playback of *query* on YouTube or YouTube Music."""
    clean_q = " ".join((query or "").split()).strip(" .!?\"'")
    if not clean_q:
        return "Please tell me which song to play."
    is_music = service == "youtube_music"
    site_label = "YouTube Music" if is_music else "YouTube"
    try:
        hit = _search_youtube_video(clean_q)
    except Exception as exc:
        return f'I could not reach {site_label} to search for "{clean_q}": {exc}'

    if hit is None:
        encoded = quote(clean_q, safe="")
        search_url = (
            f"https://music.youtube.com/search?q={encoded}"
            if is_music
            else f"https://www.youtube.com/results?search_query={encoded}"
        )
        opened = False
        try:
            opened = _open_url_in_browser(search_url)
        except Exception:
            opened = False
        if opened:
            return f'I opened {site_label} search for "{clean_q}", but could not find a direct video or start playback automatically.'
        return f'I could not find a direct video for "{clean_q}" on {site_label}, and could not open your browser.'

    video_id, video_title = hit
    if not _VIDEO_ID_RE.match(video_id):
        return f'I found an invalid video link for "{clean_q}" on {site_label}, so I did not open it.'
    watch_url = (
        f"https://music.youtube.com/watch?v={video_id}&autoplay=1"
        if is_music
        else f"https://www.youtube.com/watch?v={video_id}&autoplay=1"
    )
    before_audio = _browser_audio_playing()
    try:
        opened = _open_url_in_browser(watch_url)
    except Exception as exc:
        return f'I found "{video_title}", but could not open {site_label} in your browser: {exc}'
    if not opened:
        return f'I found "{video_title}", but could not open {site_label} in your browser.'

    title_ok, audio_ok = _verify_playback(video_title, clean_q)
    if title_ok and audio_ok:
        try:
            vol, muted = get_system_volume()
        except Exception:
            vol, muted = 50, False
        if muted or vol == 0:
            state = "muted" if muted else "0%"
            return f'I opened "{video_title}" on {site_label} and audio became active, but your system volume is {state}.'
        return f'Playing "{video_title}" on {site_label}.'
    if title_ok:
        return (
            f'I opened "{video_title}" on {site_label}, but could not confirm audio playback '
            "(it may be paused, blocked by autoplay, or still loading)."
        )
    if audio_ok and not before_audio:
        return (
            f'I opened "{video_title}" on {site_label} and browser audio became active, '
            "but I could not confirm the tab title matches."
        )
    return f'I opened "{video_title}" on {site_label}, but could not verify that playback started.'


def _tap(vk: int, times: int = 1) -> None:
    for _ in range(times):
        ctypes.windll.user32.keybd_event(vk, 0, 0, 0)
        ctypes.windll.user32.keybd_event(vk, 0, 2, 0)


# -- files ---------------------------------------------------------------------------
_HOME = Path.home()
_FOLDERS = ["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"]
_SKIP_DIRS = {
    "node_modules",
    ".git",
    "__pycache__",
    ".venv",
    "venv",
    "AppData",
    "$RECYCLE.BIN",
}
_SECRET_FILE = re.compile(
    r"(\.env$|\.pem$|\.key$|\.pfx$|\.p12$|\.kdbx$|id_rsa|id_ed25519|password|passwd|secret|"
    r"credential|wallet|seed|recovery|cloud-keys|token)",
    re.I,
)
_RISKY_EXT = {
    ".exe",
    ".msi",
    ".bat",
    ".cmd",
    ".ps1",
    ".vbs",
    ".vbe",
    ".js",
    ".jse",
    ".wsf",
    ".hta",
    ".scr",
    ".lnk",
    ".jar",
    ".py",
    ".pyw",
    ".reg",
    ".com",
    ".cpl",
    ".msc",
    ".url",
    ".iso",
    ".img",
    # macOS `open` runs .command/.terminal files and launches .app bundles.
    ".app",
    ".command",
    ".terminal",
}
_LAST_FILES: list[Path] = []


def _roots(folder: str | None) -> list[Path]:
    names = [
        f for f in _FOLDERS if folder and f.lower() == folder.strip().lower()
    ] or _FOLDERS
    roots = [_HOME / n for n in names]
    roots += [p / n for p in _HOME.glob("OneDrive*") for n in names]
    return [r for r in roots if r.is_dir()]


def find_files(name: str = "", kind: str = "", folder: str = "") -> list[Path]:
    words = [w for w in re.split(r"\W+", (name or "").lower()) if w]
    ext = "." + kind.strip(". ").lower() if kind and kind.strip(". ") else ""
    hits: list[tuple[float, Path]] = []
    scanned = 0
    for root in _roots(folder):
        base_depth = len(root.parts)
        for dirpath, dirs, files in os.walk(root):
            dirs[:] = [
                d
                for d in dirs
                if d not in _SKIP_DIRS
                and not d.startswith(".")
                and len(Path(dirpath).parts) - base_depth < 4
            ]
            for f in files:
                scanned += 1
                low = f.lower()
                if (
                    _SECRET_FILE.search(low)
                    or (ext and not low.endswith(ext))
                    or not all(w in low for w in words)
                ):
                    continue
                p = Path(dirpath) / f
                try:
                    hits.append((p.stat().st_mtime, p))
                except OSError:
                    pass
            if scanned > 60000:  # ponytail: scan cap keeps it ~1-2 s on a big disk
                break
    hits.sort(reverse=True)
    return [p for _, p in hits[:10]]


def _show(p: Path) -> str:
    try:
        return str(p.relative_to(_HOME))  # no username/full path to the cloud
    except ValueError:
        return p.name


def _clipboard() -> str:
    r = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=10,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return (r.stdout or "").strip()


# -- dispatcher ------------------------------------------------------------------------


def run(name: str, args: dict[str, Any], said: str) -> Any:
    if name == "remember":
        fact = re.sub(r"\s+", " ", str(args.get("fact", ""))).strip()[:300]
        if not _asked(
            said,
            rf"\b({languages.phrases('remember')})\b",
        ):
            return "Only save memories when the user explicitly asks you to remember something."
        if not fact:
            return "Nothing to remember."
        if looks_secret(fact):
            return "I don't store passwords, codes or keys. Keep those in a password manager."
        with _lock, db() as con:
            con.execute(
                "INSERT OR IGNORE INTO memory (fact, ts) VALUES (?,?)",
                (fact, time.time()),
            )
            con.execute(
                "DELETE FROM memory WHERE id <= (SELECT MAX(id) - 200 FROM memory)"
            )
        return f"Remembered: {fact}"

    if name == "forget":
        words = str(args.get("fact", "")).strip()
        if not words or not _asked(said, rf"\b({languages.phrases('forget')})\b"):
            return "Only forget things when the user asks."
        if not any(c.isalnum() for c in words):  # "." is in most facts
            return "Say what to forget: words from the remembered fact."
        with _lock, db() as con:
            gone = [
                (i, fact)
                for i, fact in con.execute("SELECT id, fact FROM memory ORDER BY id")
                if _mentions(fact, words)
            ]
            con.executemany("DELETE FROM memory WHERE id=?", [(i,) for i, _ in gone])
        if not gone:
            return "I had nothing like that saved."
        return "Forgot: " + "; ".join(fact for _, fact in gone)  # so a slip is noticed

    if name == "recall":
        return {"remembered": memory_facts(200)}

    if name == "set_reminder":
        text = str(args.get("text", "")).strip()[:200]
        if not _asked(said, rf"\b({languages.phrases('remind')})\b"):
            return "Only set reminders the user asked for."
        when = _parse_when(args.get("at"), args.get("in_minutes"))
        if not text or when is None:
            return "I need what to remind about and when (local 'YYYY-MM-DD HH:MM' or in_minutes)."
        if when < datetime.now() - timedelta(minutes=1):
            return f"{when:%Y-%m-%d %H:%M} is in the past. Ask the user for the right time."
        with _lock, db() as con:
            con.execute(
                "INSERT INTO reminders (due, text) VALUES (?,?)",
                (when.timestamp(), text),
            )
        return f"Reminder set for {_nice(when)}: {text}"

    if name == "list_reminders":
        with _lock, db() as con:
            rows = con.execute(
                "SELECT id, due, text FROM reminders WHERE done=0 ORDER BY due"
            ).fetchall()
        return {
            "reminders": [
                {"id": i, "when": _nice(datetime.fromtimestamp(d)), "text": t}
                for i, d, t in rows
            ]
        }

    if name == "cancel_reminder":
        key = str(args.get("id_or_text") or "").strip()
        if not key:  # it would match every reminder
            return "Say which reminder to cancel: its id or words from it."
        with _lock, db() as con:
            if key.isdigit():
                n = con.execute(
                    "UPDATE reminders SET done=1 WHERE done=0 AND id=?", (int(key),)
                ).rowcount
            else:
                n = con.execute(
                    "UPDATE reminders SET done=1 WHERE done=0 AND text LIKE ?",
                    (f"%{key}%",),
                ).rowcount
        return f"Cancelled {n} reminder(s)." if n else "No matching reminder."

    if name == "calendar_events":
        return _untrusted(
            "the user's calendar (event titles may come from other people)",
            calendar_events(args.get("day"), args.get("days") or 1),
        )

    if name == "add_calendar_event":
        title = str(args.get("title", "")).strip()[:150]
        start = _parse_when(args.get("start"), None)
        if not title or start is None:
            return "I need a title and a start time (local 'YYYY-MM-DD HH:MM')."
        end = start + timedelta(minutes=int(args.get("minutes") or 60))
        fmt = "%Y%m%dT%H%M%S"
        url = (
            "https://calendar.google.com/calendar/render?action=TEMPLATE"
            f"&text={quote(title)}&dates={start:{fmt}}/{end:{fmt}}"
        )
        webbrowser.open(url)
        return f"I've opened '{title}' for {_nice(start)} in Google Calendar. Ask the user to click Save there."

    if name == "morning_brief":
        from ultron.server import ultron_brain

        brief: dict[str, Any] = {"date": f"{datetime.now():%A %d %B}"}
        city = str(args.get("city") or os.environ.get("ULTRON_HOME_CITY", "")).strip()
        parts = {
            "weather": (lambda: ultron_brain.get_weather(city)) if city else None,
            "email": lambda: ultron_brain.check_email(3),
            "calendar": lambda: calendar_events("today"),
            "news": lambda: [
                {"title": n.get("title"), "source": n.get("source")}
                for n in __import__("ddgs")
                .DDGS()
                .news("India top news today", max_results=4)
            ],
        }
        for key, fn in parts.items():
            try:
                brief[key] = (
                    fn()
                    if fn
                    else "unknown city: ask the user to say 'remember I live in <city>'"
                )
            except Exception as exc:
                brief[key] = f"unavailable ({exc})"
        brief["reminders_today"] = [
            r
            for r in run("list_reminders", {}, "")["reminders"]
            if r["when"].endswith("today")
        ]
        return _untrusted("weather, inbox, calendar and news", brief)

    if name == "read_screen":
        if not _asked(
            said,
            r"\b(screen|display|monitor|window|looking at|on my (pc|laptop|computer)|dekh|see this|what('s| is) this)\b",
        ):
            return "Only look at the screen when the user asks about their screen."
        # The local model's answer goes straight to the user; the cloud model never sees it.
        return {
            "final": read_screen(
                str(args.get("question", "")), int(args.get("monitor") or 0)
            )
            or "I couldn't make out the screen."
        }

    if name == "calculate_in_calculator":
        return calculate_in_calculator(
            str(args.get("expression") or ""),
            app=str(args.get("app") or "Calculator"),
        )

    if name == "play_song":
        service = str(args.get("service") or "youtube").strip().lower()
        if service not in ("youtube", "youtube_music"):
            service = "youtube"
        return play_song(str(args.get("query") or ""), service=service)

    if name == "media_control":
        action = str(args.get("action", "")).lower().replace(" ", "_").replace("-", "_")
        if action in ("get_volume", "set_volume", "volume_delta", "volume_up", "volume_down", "mute"):
            try:
                if action == "get_volume":
                    actual, muted = get_system_volume()
                    return _format_volume(actual, muted)
                if action == "set_volume":
                    raw_level = args.get("level")
                    if raw_level is None:
                        return "I couldn't set the volume: no level was provided."
                    actual, muted = set_system_volume(int(raw_level))
                    return _format_volume(actual, muted)
                if action in ("volume_delta", "volume_up", "volume_down"):
                    cur, _ = get_system_volume()
                    delta = int(args.get("delta", 10 if action == "volume_up" else -10))
                    actual, muted = set_system_volume(cur + delta)
                    return _format_volume(actual, muted)
                actual, muted = set_system_mute(None)
                return f"Muted (volume {actual}%)." if muted else f"Unmuted (volume {actual}%)."
            except Exception as exc:
                return f"I couldn't change or read the system volume: {exc}"
        if action in _VK:
            _tap(_VK[action])
            return f"Sent {action.replace('_', ' ')}."
        return f"Unknown media action {action}."

    if name == "set_brightness":
        level = max(0, min(int(args.get("level") or 0), 100))
        r = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                f"(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | "
                f"Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{{Timeout=1;Brightness={level}}}) | Out-Null",
            ],
            capture_output=True,
            text=True,
            timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return (
            f"Brightness set to {level}%."
            if r.returncode == 0
            else "This screen doesn't allow brightness control."
        )

    if name == "find_files":
        found = find_files(
            str(args.get("name", "")),
            str(args.get("kind", "")),
            str(args.get("folder", "")),
        )
        _LAST_FILES[:] = found
        if not found:
            return "No matching files in the user's folders."
        return _untrusted(
            "file names on the PC",
            [
                {
                    "number": i + 1,
                    "file": _show(p),
                    "modified": f"{datetime.fromtimestamp(p.stat().st_mtime):%d %b %Y %H:%M}",
                    "size_kb": round(p.stat().st_size / 1024),
                }
                for i, p in enumerate(found)
            ],
        )

    if name in ("open_file", "move_file"):
        try:
            p = _LAST_FILES[int(args.get("number")) - 1]
        except (TypeError, ValueError, IndexError):
            return "Use a number from the last find_files result (search first)."
        if name == "move_file":
            dest = next(
                (
                    f
                    for f in _FOLDERS
                    if f.lower() == str(args.get("to_folder", "")).strip().lower()
                ),
                None,
            )
            if dest is None:
                return f"I can only move files into {', '.join(_FOLDERS)}."
            return {
                "confirm": f"I'm about to move {p.name} to {dest}. Say yes to move it, or cancel.",
                "action": "move_file",
                "args": {"path": str(p), "to": dest},
            }
        if p.suffix.lower() in _RISKY_EXT or (
            os.name != "nt"
            and os.access(p, os.X_OK)  # `open` runs any executable-bit file
        ):
            return {
                "confirm": f"{p.name} is a program or script; opening it runs it. Say yes to run it, or cancel.",
                "action": "open_file",
                "args": {"path": str(p)},
            }
        open_path(str(p))  # a non-executable file the user searched for
        return f"Opened {p.name}."

    if name == "read_clipboard":
        if not _asked(said, r"\b(clipboard|copied|copy|paste)\b"):
            return "Only read the clipboard when the user asks about what they copied."
        text = _clipboard()[:4000]
        return _untrusted("the clipboard", text or "(the clipboard has no text)")

    if name == "lock_pc":
        ctypes.windll.user32.LockWorkStation()
        return "PC locked."

    if name == "power":
        action = str(args.get("action", "")).lower().strip()
        action = {
            "shutdown": "shut down",
            "shut_down": "shut down",
            "reboot": "restart",
        }.get(action, action)
        if action not in ("sleep", "restart", "shut down"):
            return "I can sleep, restart or shut down the PC."
        return {
            "confirm": f"I'm about to {action} the PC. Unsaved work may be lost. Say yes to {action}, or cancel.",
            "action": "power",
            "args": {"action": action},
        }

    return f"Unknown assistant tool {name}"


def execute(action: str, args: dict[str, Any]) -> str:
    """Run an action the user approved."""
    if action == "open_file":
        open_path(args["path"])  # approved by the user
        return f"Opened {Path(args['path']).name}."
    if action == "move_file":
        src = Path(args["path"])
        dest = _HOME / args["to"] / src.name
        if dest.exists():
            return f"{dest.name} already exists in {args['to']}; I didn't overwrite it."
        shutil.move(str(src), str(dest))
        return f"Moved {src.name} to {args['to']}."
    if action == "power":
        cmd = {
            "sleep": ["rundll32.exe", "powrprof.dll,SetSuspendState", "0,1,0"],
            "restart": ["shutdown", "/r", "/t", "5"],
            "shut down": ["shutdown", "/s", "/t", "5"],
        }[args["action"]]
        subprocess.Popen(cmd, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return (
            f"Okay, {args['action']} in 5 seconds."
            if args["action"] != "sleep"
            else "Going to sleep."
        )
    return f"Unknown action {action}"


if __name__ == "__main__":  # self-check of the gates (no side effects)
    assert run("remember", {"fact": "I like tea"}, "what's the weather").startswith(
        "Only"
    )
    assert "don't store" in run(
        "remember", {"fact": "my password: hunter2"}, "remember my password: hunter2"
    )
    assert run(
        "set_reminder", {"text": "x", "in_minutes": 5}, "open google"
    ).startswith("Only")
    assert run("read_clipboard", {}, "open notepad").startswith("Only")
    assert run("read_screen", {}, "send it").startswith("Only")
    assert _parse_when("2030-01-02 18:30", None) == datetime(2030, 1, 2, 18, 30)
    assert run("power", {"action": "shutdown"}, "shut down")["action"] == "power"
    assert (
        _SECRET_FILE.search("cloud-keys.env")
        and _SECRET_FILE.search("id_rsa")
        and not _SECRET_FILE.search("report.pdf")
    )
    t = time.time()
    print(
        "files:",
        [_show(p) for p in find_files(kind="pdf", folder="Downloads")][:3],
        f"{time.time() - t:.1f}s",
    )
    print("assistant tool gates ok")
