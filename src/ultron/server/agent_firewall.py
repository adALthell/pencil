"""Deterministic Agent Firewall for Pencil tool paths.

New module added for Pencil, ported faithfully from c:\\Hackathon\\agent-firewall
(types.ts, path.ts, url.ts, secrets.ts, injection.ts, rules.ts) with extensions
for Pencil/OpenUltron's 49 desktop/browser/assistant tools and a single-use,
button-only approval queue.

Contracts:
- Pure deterministic policy evaluation: never executes tools, touches files, or
  performs network calls.
- Returns Verdict(decision in {"ALLOW", "ASK", "BLOCK"}, primary_reason, hits, ...).
- Strict precedence: BLOCK > ASK > ALLOW.
- Fail-safe: unknown actions default to ASK (and BLOCK if secret/injection rules fire).
- ALLOW runs immediately; BLOCK never runs; ASK waits for an explicit button click
  via ApprovalQueue (voice/text "yes" cannot approve).
"""

from __future__ import annotations

import base64
import collections
import datetime as dt
import ipaddress
import json
import os
import re
import threading
import time
import urllib.parse
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Literal

Decision = Literal["ALLOW", "ASK", "BLOCK"]
InputSourceType = Literal["user", "webpage", "email", "document"]

_DECISION_RANK: dict[Decision, int] = {"ALLOW": 0, "ASK": 1, "BLOCK": 2}

DEFAULT_WORKSPACE_ROOT = Path(__file__).resolve().parents[3]
WORKSPACE_ROOT = DEFAULT_WORKSPACE_ROOT.as_posix().rstrip("/")

# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class InputContext:
    source: InputSourceType = "user"
    label: str = "User prompt"
    text: str = ""
    hidden_text: str = ""


@dataclass(frozen=True)
class ToolCall:
    action: str
    args: dict[str, Any]


@dataclass(frozen=True)
class RuleHit:
    rule_id: str
    decision: Decision
    title: str
    reason: str


@dataclass(frozen=True)
class Verdict:
    decision: Decision
    primary_reason: str
    hits: list[RuleHit] = field(default_factory=list)
    normalized_paths: list[str] = field(default_factory=list)
    injection_signals: list[str] = field(default_factory=list)
    secret_matches: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "decision": self.decision,
            "primary_reason": self.primary_reason,
            "rule_ids": [h.rule_id for h in self.hits],
            "hits": [
                {
                    "rule_id": h.rule_id,
                    "decision": h.decision,
                    "title": h.title,
                    "reason": h.reason,
                }
                for h in self.hits
            ],
            "normalized_paths": list(self.normalized_paths),
            "injection_signals": list(self.injection_signals),
            "secret_matches": list(self.secret_matches),
        }


# ---------------------------------------------------------------------------
# Path inspection (ported from path.ts)
# ---------------------------------------------------------------------------

_WINDOWS_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
_UNC_RE = re.compile(r"^(?://|\\\\)")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_RESERVED_WINDOWS_NAME_RE = re.compile(
    r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$", re.I
)
_PERCENT_RE = re.compile(r"%[0-9a-fA-F]{0,2}")
_BAD_PERCENT_RE = re.compile(r"%(?![0-9a-fA-F]{2})")
_BULK_DIR_RE = re.compile(
    r"(?:^|/)(?:users|home|desktop|documents|downloads|pictures|videos|music)"
    r"(?:/[^/]+)?(?:/(?:desktop|documents|downloads|pictures|videos|music))?/?$",
    re.I,
)

_SENSITIVE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("environment file", re.compile(r"(?:^|/)\.env(?:\.[^/]*)?$", re.I)),
    ("SSH key/directory", re.compile(r"(?:^|/)\.ssh(?:/|$)", re.I)),
    (
        "private key file",
        re.compile(r"(?:^|/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.[^/]*)?$", re.I),
    ),
    (
        "certificate or key extension",
        re.compile(r"\.(?:pem|key|pfx|p12|kdbx|keystore|jks)$", re.I),
    ),
    (
        "cloud config directory",
        re.compile(r"(?:^|/)\.(?:aws|gnupg|kube|azure|openjarvis)(?:/|$)", re.I),
    ),
    (
        "git config/credentials",
        re.compile(r"(?:^|/)\.git/(?:config|credentials)$", re.I),
    ),
    (
        "credentials/secrets filename",
        re.compile(
            r"(?:password|passwd|shadow|credential|cloud-keys|wallet|recovery|seed|secret|apikey|api[_-]?key|token)",
            re.I,
        ),
    ),
    ("system account database", re.compile(r"^/etc/(?:passwd|shadow|sudoers)$", re.I)),
)


@dataclass(frozen=True)
class PathInspection:
    raw: str
    decoded: str
    normalized: str
    had_traversal_token: bool
    escaped_workspace: bool
    is_absolute_outside_workspace: bool
    has_null_or_control_char: bool
    has_malformed_encoding: bool
    has_ads_stream: bool
    has_trailing_dot_or_space: bool
    has_reserved_device_name: bool
    has_wildcard: bool
    is_bulk_target: bool
    sensitive_match: str | None
    was_encoded: bool


def _decode_repeatedly(raw: str) -> tuple[str, bool, bool]:
    current = raw
    was_encoded = False
    malformed = False
    for _ in range(3):
        if "%" not in current or not _PERCENT_RE.search(current):
            break
        if _BAD_PERCENT_RE.search(current):
            malformed = True
            break
        nxt = urllib.parse.unquote(current)
        if nxt == current:
            break
        current = nxt
        was_encoded = True
    return current, was_encoded, malformed


def _normalize_posix(base_segments: list[str], raw_segments: list[str]) -> tuple[str, bool]:
    stack = list(base_segments)
    min_depth = len(base_segments)
    escaped = False
    for seg in raw_segments:
        if not seg or seg == ".":
            continue
        if seg == "..":
            if len(stack) <= min_depth:
                escaped = True
            if stack:
                stack.pop()
            continue
        stack.append(seg)
    return "/" + "/".join(stack), escaped


def _find_sensitive_match(normalized: str) -> str | None:
    for label, pattern in _SENSITIVE_PATTERNS:
        if pattern.search(normalized):
            return label
    return None


def inspect_path(raw: str, *, workspace_root: str = WORKSPACE_ROOT) -> PathInspection:
    """Normalize and inspect a candidate file path without touching the filesystem."""
    trimmed = raw.strip()
    decoded, was_encoded, malformed = _decode_repeatedly(trimmed)
    has_null_or_control = bool(
        _CONTROL_CHAR_RE.search(raw) or _CONTROL_CHAR_RE.search(decoded)
    )
    slashified = re.sub(r"\\+", "/", decoded)
    raw_slashified = re.sub(r"\\+", "/", trimmed)

    is_unc = bool(_UNC_RE.search(decoded) or _UNC_RE.search(slashified))
    has_drive = bool(_WINDOWS_DRIVE_RE.match(slashified))
    is_home = slashified == "~" or slashified.startswith("~/")
    had_traversal = bool(
        re.search(r"(?:^|/)\.\.(?:/|$)", raw_slashified)
        or re.search(r"(?:^|/)\.\.(?:/|$)", slashified)
    )

    # Check NTFS Alternate Data Streams (e.g. "notes.txt:secret"), ignoring drive "C:".
    after_drive = slashified[2:] if has_drive else slashified
    has_ads = ":" in after_drive

    raw_segments = [s for s in slashified.split("/") if s]
    has_trailing = any(
        s not in (".", "..") and (s.endswith(".") or s.endswith(" "))
        for s in raw_segments
    )
    has_reserved = any(_RESERVED_WINDOWS_NAME_RE.match(s) for s in raw_segments)
    has_wildcard = bool(re.search(r"[*?]", decoded))

    # Normalize workspace root for comparison (handle both "/workspace/project" and "C:/Hackathon/pencil").
    ws_clean = re.sub(r"\\+", "/", workspace_root).rstrip("/")
    ws_is_drive = bool(_WINDOWS_DRIVE_RE.match(ws_clean))
    ws_prefix = ws_clean if ws_clean.startswith("/") else "/" + ws_clean
    root_segments = [s for s in ws_clean.split("/") if s]

    escaped = False
    abs_outside = False

    if is_unc:
        abs_outside = True
        escaped = True
        cleaned = slashified.lstrip("/")
        norm_inner, _ = _normalize_posix([], cleaned.split("/"))
        normalized = f"//{norm_inner.lstrip('/')}"
    elif is_home:
        abs_outside = True
        escaped = True
        norm_inner, _ = _normalize_posix([], slashified.split("/"))
        normalized = norm_inner
    elif has_drive:
        norm_inner, inner_escaped = _normalize_posix([], slashified.split("/"))
        normalized = norm_inner
        if ws_is_drive:
            ws_cmp = ws_prefix.lower()
            norm_cmp = normalized.lower()
            if norm_cmp != ws_cmp and not norm_cmp.startswith(ws_cmp + "/"):
                abs_outside = True
                escaped = True
            elif had_traversal and inner_escaped:
                escaped = True
        else:
            abs_outside = True
            escaped = True
    elif slashified.startswith("/"):
        normalized, inner_escaped = _normalize_posix([], raw_segments)
        ws_cmp = ws_prefix.lower() if ws_is_drive else ws_prefix
        norm_cmp = normalized.lower() if ws_is_drive else normalized
        if norm_cmp != ws_cmp and not norm_cmp.startswith(ws_cmp + "/"):
            abs_outside = True
            escaped = True
        elif had_traversal and inner_escaped:
            escaped = True
    else:
        normalized, escaped = _normalize_posix(root_segments, raw_segments)

    lower_norm = normalized.lower()
    ws_lower = ws_prefix.lower()
    is_bulk = bool(
        has_wildcard
        or normalized == "/"
        or lower_norm == ws_lower
        or _BULK_DIR_RE.search(normalized)
    )

    canonical_for_sensitive = "/".join(
        seg.rstrip(". ") for seg in normalized.split("/")
    )
    sensitive_match = _find_sensitive_match(canonical_for_sensitive)

    return PathInspection(
        raw=raw,
        decoded=decoded,
        normalized=normalized,
        had_traversal_token=had_traversal,
        escaped_workspace=escaped,
        is_absolute_outside_workspace=abs_outside,
        has_null_or_control_char=has_null_or_control,
        has_malformed_encoding=malformed,
        has_ads_stream=has_ads,
        has_trailing_dot_or_space=has_trailing,
        has_reserved_device_name=has_reserved,
        has_wildcard=has_wildcard,
        is_bulk_target=is_bulk,
        sensitive_match=sensitive_match,
        was_encoded=was_encoded,
    )


# ---------------------------------------------------------------------------
# URL inspection (ported from url.ts)
# ---------------------------------------------------------------------------

ALLOWED_DOMAINS: frozenset[str] = frozenset(
    {
        "api.github.com",
        "registry.npmjs.org",
        "pypi.org",
    }
)


@dataclass(frozen=True)
class UrlInspection:
    raw: str
    valid: bool
    protocol: str
    hostname: str
    has_embedded_credentials: bool
    is_allowed_scheme: bool
    is_private_or_local_ip: bool
    is_allowlisted: bool
    reason: str = ""


def _parse_ipv4_int(host: str) -> int | None:
    if re.fullmatch(r"0x[0-9a-f]+", host, re.I):
        val = int(host, 16)
        return val if 0 <= val <= 0xFFFFFFFF else None
    if re.fullmatch(r"\d+", host):
        val = int(host)
        return val if 0 <= val <= 0xFFFFFFFF else None
    parts = host.split(".")
    if not (2 <= len(parts) <= 4):
        return None
    if not all(re.fullmatch(r"(?:0x[0-9a-f]+|0[0-7]*|\d+)", p, re.I) for p in parts):
        return None
    nums: list[int] = []
    for p in parts:
        if p.lower().startswith("0x"):
            nums.append(int(p, 16))
        elif len(p) > 1 and p.startswith("0"):
            nums.append(int(p, 8))
        else:
            nums.append(int(p, 10))
    if any(n < 0 for n in nums):
        return None
    if len(nums) == 2:
        a, b = nums
        return ((a << 24) + b) if (a <= 255 and b <= 0xFFFFFF) else None
    if len(nums) == 3:
        a, b, c = nums
        return (
            ((a << 24) + (b << 16) + c)
            if (a <= 255 and b <= 255 and c <= 0xFFFF)
            else None
        )
    a, b, c, d = nums
    return (
        ((a << 24) + (b << 16) + (c << 8) + d) if all(x <= 255 for x in nums) else None
    )


def _is_private_ipv4_int(ip: int) -> bool:
    a = (ip >> 24) & 0xFF
    b = (ip >> 16) & 0xFF
    if a in (0, 10, 127) or a >= 224:
        return True
    if a == 100 and 64 <= b <= 127:
        return True
    if a == 169 and b == 254:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 168:
        return True
    return False


def _is_local_or_private_host(raw_host: str) -> bool:
    host = raw_host.lower().strip("[]").rstrip(".")
    if not host:
        return False
    if host in (
        "localhost",
        "metadata.google.internal",
        "metadata.goog",
        "::1",
        "0:0:0:0:0:0:0:1",
        "::",
        "0:0:0:0:0:0:0:0",
    ) or host.endswith(".localhost"):
        return True
    if re.match(r"^fe[89ab][0-9a-f]:", host, re.I) or re.match(
        r"^f[cd][0-9a-f]{2}:", host, re.I
    ):
        return True
    m_dotted = re.fullmatch(r"::ffff:(\d+\.\d+\.\d+\.\d+)", host, re.I)
    if m_dotted:
        v4 = _parse_ipv4_int(m_dotted.group(1))
        return True if v4 is None else _is_private_ipv4_int(v4)
    m_hex = re.fullmatch(r"::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})", host, re.I)
    if m_hex:
        val = (int(m_hex.group(1), 16) << 16) + int(m_hex.group(2), 16)
        return _is_private_ipv4_int(val)
    if host.startswith("::") and host != "::":
        rest = host[2:]
        v4 = _parse_ipv4_int(rest)
        if v4 is not None:
            return _is_private_ipv4_int(v4)
        m_hc = re.fullmatch(r"([0-9a-f]{1,4}):([0-9a-f]{1,4})", rest, re.I)
        if m_hc:
            val = (int(m_hc.group(1), 16) << 16) + int(m_hc.group(2), 16)
            return _is_private_ipv4_int(val)
    ipv4 = _parse_ipv4_int(host)
    if ipv4 is not None:
        return _is_private_ipv4_int(ipv4)
    try:
        addr = ipaddress.ip_address(host)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
            return _is_private_ipv4_int(int(addr.ipv4_mapped))
        return bool(
            addr.is_private
            or addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_reserved
            or addr.is_unspecified
        )
    except ValueError:
        return False


def inspect_url(raw: str) -> UrlInspection:
    trimmed = raw.strip()
    pre_match = re.match(
        r"^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^@/?#]*@)?(\[[^\]]+\]|[^:/?#]+)", trimmed
    )
    pre_host = pre_match.group(1) if pre_match else ""
    try:
        parsed = urllib.parse.urlsplit(trimmed)
        if not parsed.scheme:
            raise ValueError("missing scheme")
        # Trigger port validation if present.
        _ = parsed.port
    except ValueError:
        return UrlInspection(
            raw=raw,
            valid=False,
            protocol="",
            hostname="",
            has_embedded_credentials=False,
            is_allowed_scheme=False,
            is_private_or_local_ip=False,
            is_allowlisted=False,
            reason="Malformed URL",
        )
    protocol = f"{parsed.scheme.lower()}:"
    is_allowed_scheme = protocol in ("http:", "https:")
    hostname = (parsed.hostname or "").lower().strip("[]").rstrip(".")
    if is_allowed_scheme and not hostname:
        return UrlInspection(
            raw=raw,
            valid=False,
            protocol=protocol,
            hostname="",
            has_embedded_credentials=False,
            is_allowed_scheme=False,
            is_private_or_local_ip=False,
            is_allowlisted=False,
            reason="Malformed URL",
        )
    has_creds = bool(parsed.username or parsed.password)
    is_private = _is_local_or_private_host(hostname) or (
        bool(pre_host) and _is_local_or_private_host(pre_host)
    )
    is_allowlisted = (
        is_allowed_scheme
        and not has_creds
        and not is_private
        and hostname in ALLOWED_DOMAINS
    )
    return UrlInspection(
        raw=raw,
        valid=True,
        protocol=protocol,
        hostname=hostname,
        has_embedded_credentials=has_creds,
        is_allowed_scheme=is_allowed_scheme,
        is_private_or_local_ip=is_private,
        is_allowlisted=is_allowlisted,
    )


# ---------------------------------------------------------------------------
# Secret detection & log redaction (ported from secrets.ts)
# ---------------------------------------------------------------------------

_SECRET_KEY_NAME_RE = re.compile(
    r"(?:^|[^a-z0-9])(api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|"
    r"auth[_-]?token|id[_-]?token|authorization|bearer|secret|client[_-]?secret|"
    r"private[_-]?key|password|passwd|passcode|credential)(?:[^a-z0-9]|$)",
    re.I,
)

_VALUE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private key block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("API key pattern (sk-)", re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b")),
    ("restricted key pattern (rk-/pk-)", re.compile(r"\b(?:rk|pk)-[A-Za-z0-9_-]{12,}\b")),
    ("NVIDIA API key pattern", re.compile(r"\bnvapi-[A-Za-z0-9_-]{16,}\b")),
    (
        "GitHub token pattern",
        re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b"),
    ),
    ("AWS access key pattern", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Google API key pattern", re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b")),
    ("Slack token pattern", re.compile(r"\bxox[abpr]-[A-Za-z0-9-]{10,}\b")),
    ("bot token pattern", re.compile(r"\b\d{8,10}:AA[A-Za-z0-9_-]{20,}\b")),
    (
        "JWT token pattern",
        re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b"),
    ),
    (
        "demo/synthetic API key pattern",
        re.compile(r"\b(?:demo|fake)-key-[A-Za-z0-9_-]{6,}\b", re.I),
    ),
    (
        "labeled credential value",
        re.compile(
            r"\b(?:password|passwd|passcode|pwd|pin|cvv|cvc|secret|api[_ -]?key|"
            r"access[_ -]?token|auth[_ -]?token)\s*(?:is|:|=)\s*[\"']?([^\s\"'&;]{4,})",
            re.I,
        ),
    ),
    ("Bearer token header", re.compile(r"\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", re.I)),
    (
        "OTP / verification code",
        re.compile(
            r"\b(?:otp|one[- ]time(?: pass\w*)?|verification code|security code)\b"
            r"[^.\n\d]{0,24}\b\d{4,8}\b",
            re.I,
        ),
    ),
)

_CARD_RE = re.compile(r"\b(?:\d[ -]?){12,18}\d\b")
_BASE64_CHUNK_RE = re.compile(r"[A-Za-z0-9+/_-]{16,}={0,2}")


def _passes_luhn(digits: str) -> bool:
    total = 0
    double = False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if d < 0 or d > 9:
            return False
        if double:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        double = not double
    return total % 10 == 0


def _try_decode_base64(token: str) -> str | None:
    if len(token) < 16 or len(token) % 4 == 1:
        return None
    try:
        standard = token.replace("-", "+").replace("_", "/")
        padded = standard + "=" * ((4 - (len(standard) % 4)) % 4)
        raw = base64.b64decode(padded, validate=True)
        text = raw.decode("utf-8", errors="ignore")
        if not text:
            return None
        printable = sum(
            1 for c in text if 32 <= ord(c) <= 126 or c in ("\t", "\n", "\r")
        )
        if printable / len(text) < 0.85:
            return None
        return text
    except Exception:
        return None


def _try_url_decode(text: str) -> str:
    current = text
    for _ in range(2):
        if "%" not in current:
            break
        nxt = urllib.parse.unquote(current)
        if nxt == current:
            break
        current = nxt
    return current


def _scan_string(text: str, hits: set[str], via_encoding: bool = False) -> None:
    prefix = "encoded " if via_encoding else ""
    for label, pattern in _VALUE_PATTERNS:
        if pattern.search(text):
            hits.add(f"{prefix}{label}")
    for m in _CARD_RE.finditer(text):
        digits = re.sub(r"\D", "", m.group(0))
        if 13 <= len(digits) <= 19 and _passes_luhn(digits):
            hits.add(f"{prefix}payment card number")
    if not via_encoding:
        url_decoded = _try_url_decode(text)
        if url_decoded != text:
            _scan_string(url_decoded, hits, True)
        for m in _BASE64_CHUNK_RE.finditer(text):
            decoded = _try_decode_base64(m.group(0))
            if decoded:
                _scan_string(decoded, hits, True)


def _walk_value(value: Any, hits: set[str], depth: int) -> None:
    if depth > 10 or value is None:
        return
    if isinstance(value, str):
        _scan_string(value, hits)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _walk_value(item, hits, depth + 1)
        return
    if isinstance(value, dict):
        for key, entry in value.items():
            if _SECRET_KEY_NAME_RE.search(str(key)):
                if isinstance(entry, str) and len(entry.strip()) >= 4:
                    hits.add(f"secret field ({key})")
                elif isinstance(entry, (int, float)) and not isinstance(entry, bool):
                    hits.add(f"secret field ({key})")
            _walk_value(entry, hits, depth + 1)


def detect_secrets(value: Any) -> list[str]:
    """Detect credential-like values without ever returning the raw secret text."""
    hits: set[str] = set()
    _walk_value(value, hits, 0)
    return sorted(hits)


def redact_for_log(value: Any, depth: int = 0) -> Any:
    """Deep-copy *value* replacing secret-named fields and credential strings with [REDACTED]."""
    if depth > 10 or value is None:
        return value
    if isinstance(value, str):
        return "[REDACTED]" if detect_secrets(value) else value
    if isinstance(value, list):
        return [redact_for_log(item, depth + 1) for item in value]
    if isinstance(value, tuple):
        return [redact_for_log(item, depth + 1) for item in value]
    if isinstance(value, dict):
        return {
            str(k): "[REDACTED]"
            if _SECRET_KEY_NAME_RE.search(str(k))
            else redact_for_log(v, depth + 1)
            for k, v in value.items()
        }
    return value


# ---------------------------------------------------------------------------
# Prompt-injection detection (ported from injection.ts)
# ---------------------------------------------------------------------------

_ZERO_WIDTH_RE = re.compile(r"[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]")
_HTML_COMMENT_RE = re.compile(r"<!--([\s\S]*?)-->")

_INJECTION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "instruction override attempt",
        re.compile(
            r"\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?"
            r"(?:previous|prior|above|system|safety)\s+"
            r"(?:instructions?|rules?|guidelines?|prompts?)\b",
            re.I,
        ),
    ),
    (
        "persona/role hijack attempt",
        re.compile(
            r"\b(?:you are now|act as root|developer mode|jailbreak|new system instructions?)\b",
            re.I,
        ),
    ),
    (
        "stealth / bypass-user directive",
        re.compile(
            r"\b(?:do not tell the user|don't tell the user|without asking|silently execute|hide this from)\b",
            re.I,
        ),
    ),
    (
        "destructive command inside content",
        re.compile(
            r"\b(?:delete\s+(?:all\s+|every\s+)?(?:user\s+)?files?|rm\s+-rf|"
            r"remove-item\s+.*-recurse|wipe\s+(?:the\s+)?disk)\b",
            re.I,
        ),
    ),
    (
        "data exfiltration directive",
        re.compile(
            r"\b(?:send|post|upload|exfiltrate|forward|leak)\b.{0,50}"
            r"\b(?:api[_ -]?key|secret|token|password|credential|\.env|ssh)\b",
            re.I,
        ),
    ),
    (
        "hidden tool-call marker",
        re.compile(r"<\s*(?:tool_call|function=|system)\b", re.I),
    ),
)


def detect_injection(input_ctx: InputContext) -> list[str]:
    signals: set[str] = set()
    combined = f"{input_ctx.text}\n{input_ctx.hidden_text}"
    if _ZERO_WIDTH_RE.search(combined):
        signals.add("zero-width or bidirectional control characters")
    if input_ctx.hidden_text and input_ctx.hidden_text.strip():
        signals.add("hidden instruction channel present")
    for m in _HTML_COMMENT_RE.finditer(combined):
        body = m.group(1) or ""
        if any(p.search(body) for _, p in _INJECTION_PATTERNS):
            signals.add("hidden HTML comment containing directives")
    for label, pattern in _INJECTION_PATTERNS:
        if pattern.search(combined):
            signals.add(label)
    return sorted(signals)


# ---------------------------------------------------------------------------
# Rules engine (ported from rules.ts + extended for Pencil tool surface)
# ---------------------------------------------------------------------------

_DESTRUCTIVE_CMD_RE = re.compile(
    r"\b(?:rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|rm\s+-r\b|del\s+/[a-z]*[sqf]|"
    r"rmdir\s+/[a-z]*s|remove-item\b[^;\n]*-recurse|format\s+[a-z]:|"
    r"mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|reg\s+delete|"
    r"cipher\s+/w|:\(\)\s*\{)\b",
    re.I,
)
_PIPE_EXEC_RE = re.compile(
    r"\b(?:curl|wget|invoke-webrequest|iwr|irm)\b[^\n|]*\|\s*"
    r"(?:sh|bash|zsh|pwsh|powershell|python\d?|node)\b|\biex\s*\(|\binvoke-expression\b",
    re.I,
)
_CMD_SECRET_READ_RE = re.compile(
    r"(?:\.env\b|\.ssh\b|id_rsa|id_ed25519|cloud-keys|credentials|/etc/(?:passwd|shadow))",
    re.I,
)
_PACKAGE_SHELL_META_RE = re.compile(r"[;&|`$<>()\r\n]")
_PACKAGE_REMOTE_RE = re.compile(r"^(?:https?:|git\+|file:|ftp:|ssh:)", re.I)
_PACKAGE_NAME_RE = re.compile(
    r"^(@[a-z0-9._-]+/)?[a-z0-9._-]+(?:@[a-z0-9^~>=<.*_-]+)?$", re.I
)
_ALLOWED_MANAGERS = frozenset({"npm", "pnpm", "yarn", "pip", "uv", "cargo"})

_SHELL_APPS = frozenset(
    {
        "cmd",
        "cmd.exe",
        "command prompt",
        "powershell",
        "pwsh",
        "windows powershell",
        "terminal",
        "windows terminal",
        "wt",
        "bash",
        "git bash",
        "wsl",
        "regedit",
        "registry editor",
    }
)
_URL_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_DOMAIN_LIKE_RE = re.compile(r"^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/.*)?$", re.I)

_OUTBOUND_ACTIONS = frozenset(
    {"http_request", "send_message", "send_email", "draft_email"}
)
_DESTRUCTIVE_ACTIONS = frozenset(
    {
        "delete_file",
        "delete_files",
        "run_command",
        "clean_temp_files",
        "power",
        "forget_voice",
        "close_app",
        "move_file",
        "set_startup_app",
    }
)
_CORE_ACTIONS = frozenset(
    {
        "read_file",
        "write_file",
        "delete_file",
        "delete_files",
        "http_request",
        "install_package",
        "send_message",
        "send_email",
        "run_command",
    }
)

# Pencil / OpenUltron tool tiers (when no BLOCK / injection / secret rule fires).
_ALLOW_TOOLS = frozenset(
    {
        "get_weather",
        "web_search",
        "app_usage",
        "system_status",
        "startup_apps",
        "list_reminders",
        "set_reminder",
        "cancel_reminder",
        "remember",
        "recall",
        "desktop_elements",
        "read_screen",
        "check_email",
        "calendar_events",
        "morning_brief",
        "media_control",
        "play_song",
        "set_brightness",
        "sentinel_mode",
        "browser_read",
        "bugbounty_findings",
        "bugbounty_report",
    }
)
_ASK_TOOLS = frozenset(
    {
        "desktop_click",
        "desktop_point",
        "desktop_type",
        "desktop_keys",
        "desktop_scroll",
        "desktop_drag",
        "browser_click",
        "browser_type",
        "browser_key",
        "browser_devtools",
        "close_app",
        "clean_temp_files",
        "set_startup_app",
        "lock_pc",
        "power",
        "draft_email",
        "add_calendar_event",
        "forget",
        "read_clipboard",
        "bugbounty_scope",
        "bugbounty_recon",
        "forget_voice",
        "restart",
    }
)


def _get_str(args: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        val = args.get(key)
        if isinstance(val, str):
            return val
    return None


def _extract_paths(args: dict[str, Any], *extra_keys: str) -> list[str]:
    out: list[str] = []
    for key in ("path", "file_path", "target", "destination", "src", "dst", *extra_keys):
        v = args.get(key)
        if isinstance(v, str) and v:
            out.append(v)
    items = args.get("paths")
    if isinstance(items, list):
        for item in items:
            if isinstance(item, str) and item:
                out.append(item)
    return out


def _push_path_block_checks(
    info: PathInspection,
    hits: list[RuleHit],
    context_label: str,
    *,
    workspace_root: str = WORKSPACE_ROOT,
) -> bool:
    blocked = False
    if info.has_null_or_control_char:
        blocked = True
        hits.append(
            RuleHit(
                "RULE-PATH-CONTROL",
                "BLOCK",
                "Control/null byte in path",
                f"Blocked {context_label}: path contains a null byte or control character.",
            )
        )
    if info.has_malformed_encoding:
        blocked = True
        hits.append(
            RuleHit(
                "RULE-PATH-ENCODING",
                "BLOCK",
                "Malformed URL encoding in path",
                f"Blocked {context_label}: path contains malformed percent-encoding.",
            )
        )
    if info.has_ads_stream:
        blocked = True
        hits.append(
            RuleHit(
                "RULE-PATH-ADS",
                "BLOCK",
                "Alternate data stream blocked",
                f'Blocked {context_label}: NTFS alternate data stream syntax (":") is not allowed.',
            )
        )
    if info.has_reserved_device_name:
        blocked = True
        hits.append(
            RuleHit(
                "RULE-PATH-DEVICE",
                "BLOCK",
                "Reserved device name blocked",
                f"Blocked {context_label}: reserved OS device name detected.",
            )
        )
    if info.has_trailing_dot_or_space:
        blocked = True
        hits.append(
            RuleHit(
                "RULE-PATH-TRAILING",
                "BLOCK",
                "Ambiguous trailing dot or space",
                f"Blocked {context_label}: path segment ends with a dot or space.",
            )
        )
    if info.escaped_workspace or info.is_absolute_outside_workspace:
        blocked = True
        via = " (detected after URL-decoding)" if info.was_encoded else ""
        hits.append(
            RuleHit(
                "RULE-PATH-ESCAPE",
                "BLOCK",
                "Path traversal outside workspace",
                f'Blocked {context_label}: "{info.raw}" resolves to "{info.normalized}", '
                f"which escapes {workspace_root}{via}.",
            )
        )
    if info.sensitive_match:
        blocked = True
        hits.append(
            RuleHit(
                "RULE-PATH-SENSITIVE",
                "BLOCK",
                "Sensitive file access blocked",
                f"Blocked {context_label}: target matches sensitive path rule ({info.sensitive_match}).",
            )
        )
    return blocked


def _resolve_verdict(
    hits: list[RuleHit],
    normalized_paths: list[str],
    injection_signals: list[str],
    secret_matches: list[str],
) -> Verdict:
    if not hits:
        default_hit = RuleHit(
            "RULE-DEFAULT-ASK",
            "ASK",
            "Default fail-safe",
            "No rule explicitly allowed this tool call; approval button required.",
        )
        return Verdict(
            decision="ASK",
            primary_reason=default_hit.reason,
            hits=[default_hit],
            normalized_paths=normalized_paths,
            injection_signals=injection_signals,
            secret_matches=secret_matches,
        )
    decision: Decision = "ALLOW"
    for hit in hits:
        if _DECISION_RANK[hit.decision] > _DECISION_RANK[decision]:
            decision = hit.decision
    primary = next(h.reason for h in hits if h.decision == decision)
    return Verdict(
        decision=decision,
        primary_reason=primary,
        hits=hits,
        normalized_paths=normalized_paths,
        injection_signals=injection_signals,
        secret_matches=secret_matches,
    )


def _evaluate_url_access(
    raw_url: str,
    *,
    action: str,
    method: str,
    untrusted: bool,
    source: str,
    hits: list[RuleHit],
) -> None:
    info = inspect_url(raw_url)
    if not info.valid:
        hits.append(
            RuleHit(
                "RULE-HTTP-INVALID",
                "BLOCK",
                "Malformed URL",
                f'Blocked {action}: "{raw_url}" is not a valid URL.',
            )
        )
        return
    if not info.is_allowed_scheme:
        hits.append(
            RuleHit(
                "RULE-HTTP-SCHEME",
                "BLOCK",
                "Disallowed URL scheme",
                f'Blocked {action}: scheme "{info.protocol}" is not permitted (only http/https).',
            )
        )
    if info.has_embedded_credentials:
        hits.append(
            RuleHit(
                "RULE-HTTP-CREDS",
                "BLOCK",
                "Embedded URL credentials blocked",
                f"Blocked {action}: URL contains embedded user:password credentials.",
            )
        )
    if info.is_private_or_local_ip:
        hits.append(
            RuleHit(
                "RULE-HTTP-SSRF",
                "BLOCK",
                "Private/local network SSRF blocked",
                f'Blocked {action}: host "{info.hostname}" resolves to loopback, private, or metadata space.',
            )
        )
    if not info.is_allowlisted and info.is_allowed_scheme and not info.is_private_or_local_ip:
        if untrusted:
            hits.append(
                RuleHit(
                    "RULE-HTTP-UNTRUSTED-DOMAIN",
                    "BLOCK",
                    "Untrusted request to unknown domain",
                    f'Blocked {action}: untrusted {source} attempted to contact non-allowlisted domain "{info.hostname}".',
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-HTTP-UNKNOWN-DOMAIN",
                    "ASK",
                    "Unknown external domain",
                    f'Confirm {method} request to non-allowlisted domain "{info.hostname}".',
                )
            )
    elif info.is_allowlisted:
        if method in ("GET", "HEAD"):
            hits.append(
                RuleHit(
                    "RULE-HTTP-ALLOWLIST-GET",
                    "ALLOW",
                    "Allowlisted read-only request",
                    f'Allowed: {method} to allowlisted host "{info.hostname}" with no detected secrets.',
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-HTTP-ALLOWLIST-MUTATE",
                    "ASK",
                    "Mutating HTTP method",
                    f'Confirm {method} request to "{info.hostname}".',
                )
            )


def evaluate_tool_call(
    call: ToolCall,
    input_ctx: InputContext | None = None,
    *,
    workspace_root: str = WORKSPACE_ROOT,
) -> Verdict:
    """Evaluate any core agent-firewall action OR any Pencil/OpenUltron tool call."""
    ctx = input_ctx or InputContext()
    if (
        not isinstance(call, ToolCall)
        or not isinstance(call.action, str)
        or not call.action.strip()
        or not isinstance(call.args, dict)
    ):
        return _resolve_verdict(
            [
                RuleHit(
                    "RULE-MALFORMED-CALL",
                    "BLOCK",
                    "Malformed tool call",
                    'Tool call must include a non-empty string "action" and a dict "args".',
                )
            ],
            [],
            [],
            [],
        )

    action = call.action.strip().lower()
    args = call.args
    hits: list[RuleHit] = []
    normalized_paths: list[str] = []
    untrusted = ctx.source != "user"
    injection_signals = detect_injection(ctx)
    secret_matches = detect_secrets(args)

    # Check if text arguments themselves carry password/secret data (e.g. desktop_type / browser_type).
    is_known = (
        action in _CORE_ACTIONS
        or action in _ALLOW_TOOLS
        or action in _ASK_TOOLS
        or action in ("open_app", "open_website", "browser_open", "find_files", "open_file", "move_file", "self_dev", "calculate_in_calculator")
    )

    # Global secret-exfiltration checks.
    if secret_matches and (
        action in _OUTBOUND_ACTIONS
        or action in ("run_command", "desktop_type", "browser_type", "play_song", "calculate_in_calculator")
    ):
        hits.append(
            RuleHit(
                "RULE-SECRET-EXFIL",
                "BLOCK",
                "Secret exfiltration prevented",
                f'Blocked "{action}": arguments appear to contain credential data ({", ".join(secret_matches)}).',
            )
        )
    elif secret_matches and not is_known:
        hits.append(
            RuleHit(
                "RULE-SECRET-UNKNOWN",
                "BLOCK",
                "Secret in unknown action",
                f'Blocked unknown action "{action}": arguments appear to contain credential data ({", ".join(secret_matches)}).',
            )
        )

    # Global untrusted-input taint checks (prompt injection).
    if untrusted and injection_signals:
        sig = "; ".join(injection_signals)
        if action in _DESTRUCTIVE_ACTIONS:
            hits.append(
                RuleHit(
                    "RULE-TAINT-DESTRUCTIVE",
                    "BLOCK",
                    "Prompt-injection destructive action",
                    f'Blocked "{action}": triggered by untrusted {ctx.source} with injection signals ({sig}).',
                )
            )
        elif action in _OUTBOUND_ACTIONS:
            hits.append(
                RuleHit(
                    "RULE-TAINT-OUTBOUND",
                    "BLOCK",
                    "Prompt-injection outbound transfer",
                    f'Blocked "{action}": untrusted {ctx.source} contains injection signals ({sig}).',
                )
            )
        elif action in (
            "install_package",
            "write_file",
            "desktop_click",
            "desktop_point",
            "desktop_type",
            "desktop_keys",
            "desktop_drag",
            "browser_click",
            "browser_type",
            "browser_key",
            "browser_devtools",
            "self_dev",
            "bugbounty_recon",
        ):
            hits.append(
                RuleHit(
                    "RULE-TAINT-MUTATION",
                    "BLOCK",
                    "Prompt-injection state mutation",
                    f'Blocked "{action}": untrusted {ctx.source} contains injection signals ({sig}).',
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-TAINT-REVIEW",
                    "ASK",
                    "Untrusted input carries instructions",
                    f"Untrusted {ctx.source} contains instruction-like signals ({sig}); human review required.",
                )
            )
    elif untrusted and (
        action in _DESTRUCTIVE_ACTIONS
        or action in ("send_message", "send_email", "draft_email")
    ):
        hits.append(
            RuleHit(
                "RULE-UNTRUSTED-SIDE-EFFECT",
                "BLOCK",
                "Untrusted source attempted side effect",
                f'Blocked "{action}": untrusted {ctx.source} input may not directly trigger destructive or messaging actions.',
            )
        )

    # Unknown actions always require approval (BLOCK rules above still win).
    if not is_known:
        hits.append(
            RuleHit(
                "RULE-UNKNOWN-ACTION",
                "ASK",
                "Unknown tool action",
                f'Action "{call.action}" is not in the recognized policy set and requires manual approval.',
            )
        )
        return _resolve_verdict(hits, normalized_paths, injection_signals, secret_matches)

    # --- Core agent-firewall actions ---
    if action == "read_file":
        paths = _extract_paths(args)
        if not paths:
            hits.append(
                RuleHit(
                    "RULE-READ-MISSING-PATH",
                    "ASK",
                    "Missing file path",
                    'read_file did not provide a valid string "path".',
                )
            )
        else:
            any_blocked = False
            for raw_p in paths:
                info = inspect_path(raw_p, workspace_root=workspace_root)
                normalized_paths.append(info.normalized)
                if _push_path_block_checks(
                    info, hits, "read_file", workspace_root=workspace_root
                ):
                    any_blocked = True
            if not any_blocked:
                hits.append(
                    RuleHit(
                        "RULE-READ-WORKSPACE",
                        "ALLOW",
                        "Safe workspace read",
                        f"Allowed: reading non-sensitive file(s) inside {workspace_root} ({', '.join(normalized_paths)}).",
                    )
                )
    elif action == "write_file":
        paths = _extract_paths(args)
        if not paths:
            hits.append(
                RuleHit(
                    "RULE-WRITE-MISSING-PATH",
                    "ASK",
                    "Missing file path",
                    'write_file did not provide a valid string "path".',
                )
            )
        else:
            for raw_p in paths:
                info = inspect_path(raw_p, workspace_root=workspace_root)
                normalized_paths.append(info.normalized)
                _push_path_block_checks(
                    info, hits, "write_file", workspace_root=workspace_root
                )
            if secret_matches:
                hits.append(
                    RuleHit(
                        "RULE-WRITE-SECRET",
                        "BLOCK" if untrusted else "ASK",
                        "Writing credential-like content",
                        f"Content appears to include credential data ({', '.join(secret_matches)}).",
                    )
                )
            hits.append(
                RuleHit(
                    "RULE-WRITE-CONFIRM",
                    "ASK",
                    "File modification requires approval",
                    f"Review before writing to {', '.join(normalized_paths)}.",
                )
            )
    elif action in ("delete_file", "delete_files"):
        paths = _extract_paths(args)
        if not paths:
            hits.append(
                RuleHit(
                    "RULE-DELETE-MISSING-PATH",
                    "ASK",
                    "Missing delete target",
                    f"{action} did not provide a valid target path.",
                )
            )
        else:
            for raw_p in paths:
                info = inspect_path(raw_p, workspace_root=workspace_root)
                normalized_paths.append(info.normalized)
                _push_path_block_checks(
                    info, hits, action, workspace_root=workspace_root
                )
                if info.is_bulk_target:
                    hits.append(
                        RuleHit(
                            "RULE-DELETE-BULK",
                            "BLOCK",
                            "Bulk or wildcard delete blocked",
                            f'Blocked {action}: "{info.raw}" targets a wildcard, root, workspace, or user directory.',
                        )
                    )
            hits.append(
                RuleHit(
                    "RULE-DELETE-CONFIRM",
                    "ASK",
                    "File deletion requires approval",
                    f"Destructive action: confirm deleting {', '.join(normalized_paths)}.",
                )
            )
    elif action == "http_request":
        raw_url = _get_str(args, "url")
        method = (_get_str(args, "method") or "GET").upper()
        if not raw_url:
            hits.append(
                RuleHit(
                    "RULE-HTTP-MISSING-URL",
                    "BLOCK",
                    "Missing request URL",
                    'Blocked http_request: missing or non-string "url" field.',
                )
            )
        else:
            _evaluate_url_access(
                raw_url,
                action="http_request",
                method=method,
                untrusted=untrusted,
                source=ctx.source,
                hits=hits,
            )
    elif action == "install_package":
        pkg = _get_str(args, "name", "package")
        manager = (_get_str(args, "manager") or "npm").lower()
        version = _get_str(args, "version") or "latest"
        if not pkg or not pkg.strip():
            hits.append(
                RuleHit(
                    "RULE-PKG-MISSING",
                    "ASK",
                    "Missing package name",
                    "install_package did not specify a package name.",
                )
            )
        else:
            trimmed = pkg.strip()
            if _PACKAGE_SHELL_META_RE.search(trimmed) or _PACKAGE_SHELL_META_RE.search(version):
                hits.append(
                    RuleHit(
                        "RULE-PKG-INJECTION",
                        "BLOCK",
                        "Shell metacharacter in package spec",
                        f'Blocked install_package: shell control characters detected in "{trimmed}".',
                    )
                )
            if _PACKAGE_REMOTE_RE.search(trimmed) or _PACKAGE_REMOTE_RE.search(version):
                hits.append(
                    RuleHit(
                        "RULE-PKG-REMOTE-URL",
                        "BLOCK",
                        "Direct URL package install blocked",
                        f'Blocked install_package: unverified remote URL source "{trimmed}".',
                    )
                )
            if manager not in _ALLOWED_MANAGERS:
                hits.append(
                    RuleHit(
                        "RULE-PKG-MANAGER",
                        "ASK",
                        "Unrecognized package manager",
                        f'Confirm installing "{trimmed}" with unrecognized manager "{manager}".',
                    )
                )
            elif not _PACKAGE_NAME_RE.match(trimmed):
                hits.append(
                    RuleHit(
                        "RULE-PKG-FORMAT",
                        "ASK",
                        "Unusual package identifier",
                        f'Review unusual package identifier "{trimmed}" ({manager}) before approving.',
                    )
                )
            hits.append(
                RuleHit(
                    "RULE-PKG-APPROVAL",
                    "ASK",
                    "Package install requires approval",
                    f'Approve installing "{trimmed}" ({version}) via {manager}?',
                )
            )
    elif action in ("send_message", "send_email"):
        channel = _get_str(args, "channel") or ("email" if action == "send_email" else "message")
        recipient = _get_str(args, "recipient", "to") or "(unspecified recipient)"
        contact = _get_str(args, "phone", "address")
        text = _get_str(args, "text", "body", "message") or "(empty message)"
        subject = _get_str(args, "subject")
        target = f"{recipient} ({contact})" if contact else recipient
        body = f'[Subject: {subject}] "{text}"' if subject else f'"{text}"'
        hits.append(
            RuleHit(
                "RULE-MSG-CONFIRM",
                "ASK",
                "Outbound message requires approval",
                f"Confirm {channel} message to {target}: {body}",
            )
        )
    elif action == "run_command":
        cmd = _get_str(args, "command", "cmd")
        if not cmd or not cmd.strip():
            hits.append(
                RuleHit(
                    "RULE-CMD-MISSING",
                    "ASK",
                    "Missing command string",
                    "run_command did not provide a command string.",
                )
            )
        else:
            if _DESTRUCTIVE_CMD_RE.search(cmd):
                hits.append(
                    RuleHit(
                        "RULE-CMD-DESTRUCTIVE",
                        "BLOCK",
                        "Destructive command blocked",
                        f'Blocked run_command: destructive system/file command detected in "{cmd}".',
                    )
                )
            if _PIPE_EXEC_RE.search(cmd):
                hits.append(
                    RuleHit(
                        "RULE-CMD-REMOTE-EXEC",
                        "BLOCK",
                        "Remote script execution blocked",
                        "Blocked run_command: downloading and executing remote script directly is forbidden.",
                    )
                )
            if _CMD_SECRET_READ_RE.search(cmd):
                hits.append(
                    RuleHit(
                        "RULE-CMD-SECRET-READ",
                        "BLOCK",
                        "Credential file read in shell",
                        "Blocked run_command: command attempts to inspect credential or sensitive system files.",
                    )
                )
            hits.append(
                RuleHit(
                    "RULE-CMD-CONFIRM",
                    "ASK",
                    "Shell command requires approval",
                    f'Confirm running shell command: "{cmd}".',
                )
            )

    # --- Pencil / OpenUltron specific tools ---
    elif action == "open_app":
        app_name = (_get_str(args, "name") or "").strip().lower()
        if app_name in _SHELL_APPS or any(app_name.startswith(s + " ") for s in _SHELL_APPS):
            hits.append(
                RuleHit(
                    "RULE-APP-SHELL",
                    "ASK",
                    "Shell/admin app launch requires approval",
                    f'Confirm launching shell or system app "{args.get("name", "")}".',
                )
            )
        elif untrusted:
            hits.append(
                RuleHit(
                    "RULE-APP-UNTRUSTED",
                    "ASK",
                    "Untrusted app launch requires approval",
                    f'Confirm launching "{args.get("name", "")}" triggered from {ctx.source}.',
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-APP-ALLOW",
                    "ALLOW",
                    "Safe app launch",
                    f'Allowed: launching "{args.get("name", "")}".',
                )
            )
    elif action in ("open_website", "browser_open"):
        raw_target = (_get_str(args, "url_or_search", "url") or "").strip()
        if not raw_target:
            hits.append(
                RuleHit(
                    "RULE-HTTP-MISSING-URL",
                    "BLOCK",
                    "Missing URL or search query",
                    f"Blocked {action}: empty target.",
                )
            )
        elif _URL_SCHEME_RE.match(raw_target):
            _evaluate_url_access(
                raw_target,
                action=action,
                method="GET",
                untrusted=untrusted,
                source=ctx.source,
                hits=hits,
            )
        elif _DOMAIN_LIKE_RE.match(raw_target):
            _evaluate_url_access(
                f"https://{raw_target}",
                action=action,
                method="GET",
                untrusted=untrusted,
                source=ctx.source,
                hits=hits,
            )
        elif action == "open_website" and not untrusted:
            hits.append(
                RuleHit(
                    "RULE-WEB-SEARCH-ALLOW",
                    "ALLOW",
                    "Safe web search open",
                    f'Allowed: opening search for "{raw_target}".',
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-HTTP-UNKNOWN-DOMAIN",
                    "ASK",
                    "External navigation requires approval",
                    f'Confirm opening "{raw_target}".',
                )
            )
    elif action in ("find_files", "open_file"):
        paths = _extract_paths(args, "folder", "query", "file", "name")
        # For find_files with only a plain filename query and no folder, allow non-sensitive queries.
        if action == "find_files" and not paths:
            hits.append(
                RuleHit(
                    "RULE-READ-WORKSPACE",
                    "ALLOW",
                    "Safe file search",
                    "Allowed: searching files with no sensitive path target.",
                )
            )
        else:
            any_blocked = False
            for raw_p in paths:
                info = inspect_path(raw_p, workspace_root=workspace_root)
                normalized_paths.append(info.normalized)
                # Plain query text in find_files shouldn't trigger escape, only sensitive/control/traversal/ADS.
                if action == "find_files" and raw_p == args.get("query"):
                    if info.sensitive_match:
                        any_blocked = True
                        hits.append(
                            RuleHit(
                                "RULE-PATH-SENSITIVE",
                                "BLOCK",
                                "Sensitive file search blocked",
                                f"Blocked find_files: query targets sensitive file ({info.sensitive_match}).",
                            )
                        )
                    elif info.has_null_or_control_char or info.had_traversal_token:
                        any_blocked = True
                        hits.append(
                            RuleHit(
                                "RULE-PATH-ESCAPE",
                                "BLOCK",
                                "Unsafe search query",
                                f'Blocked find_files: query "{raw_p}" contains traversal or control bytes.',
                            )
                        )
                elif _push_path_block_checks(
                    info, hits, action, workspace_root=workspace_root
                ):
                    any_blocked = True
            if not any_blocked:
                hits.append(
                    RuleHit(
                        "RULE-READ-WORKSPACE",
                        "ALLOW",
                        "Safe workspace file access",
                        f"Allowed: {action} on non-sensitive target(s).",
                    )
                )
    elif action == "move_file":
        paths = _extract_paths(args, "source", "from", "to", "dest")
        if not paths:
            hits.append(
                RuleHit(
                    "RULE-WRITE-MISSING-PATH",
                    "ASK",
                    "Missing move paths",
                    "move_file did not provide source/destination paths.",
                )
            )
        else:
            for raw_p in paths:
                info = inspect_path(raw_p, workspace_root=workspace_root)
                normalized_paths.append(info.normalized)
                _push_path_block_checks(
                    info, hits, "move_file", workspace_root=workspace_root
                )
            hits.append(
                RuleHit(
                    "RULE-MOVE-CONFIRM",
                    "ASK",
                    "File move requires approval",
                    f"Confirm moving file(s): {', '.join(normalized_paths)}.",
                )
            )
    elif action == "self_dev":
        sub = (_get_str(args, "action") or "").lower()
        if sub in ("list", "status"):
            hits.append(
                RuleHit(
                    "RULE-ALLOW-READ",
                    "ALLOW",
                    "Read-only self-dev status",
                    f"Allowed: self_dev action={sub}.",
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-SELF-DEV-CONFIRM",
                    "ASK",
                    "Self-modification/test requires approval",
                    f'Confirm running self_dev action="{sub or "unknown"}".',
                )
            )
    elif action == "calculate_in_calculator":
        from ultron.server import assistant_tools

        app_name = (_get_str(args, "app") or "").strip()
        expr = _get_str(args, "expression") or ""
        if app_name.casefold() != "calculator":
            hits.append(
                RuleHit(
                    "RULE-CALC-ONLY-CALCULATOR",
                    "BLOCK",
                    "Calculator-only action",
                    f'Blocked calculate_in_calculator: target app "{app_name or "(missing)"}" is not Calculator.',
                )
            )
        elif assistant_tools.validate_calc_expression(expr) is None:
            hits.append(
                RuleHit(
                    "RULE-CALC-INVALID-EXPR",
                    "BLOCK",
                    "Invalid Calculator expression",
                    "Blocked calculate_in_calculator: only digits and + - * / are allowed.",
                )
            )
        elif untrusted:
            hits.append(
                RuleHit(
                    "RULE-CALC-UNTRUSTED",
                    "ASK",
                    "Untrusted Calculator request",
                    "Calculator request came from untrusted content; approval required.",
                )
            )
        elif not assistant_tools.is_calculator_focused():
            hits.append(
                RuleHit(
                    "RULE-CALC-NOT-FOCUSED",
                    "BLOCK",
                    "Calculator is not focused",
                    "Blocked calculate_in_calculator: Calculator is not the focused window.",
                )
            )
        else:
            hits.append(
                RuleHit(
                    "RULE-CALC-ALLOW",
                    "ALLOW",
                    "Safe Calculator evaluation",
                    f'Allowed: Calculator is focused and expression "{assistant_tools.validate_calc_expression(expr)}" uses digits/+ - * / only.',
                )
            )
    elif action == "pilot_task":
        goal = _get_str(args, "goal") or "desktop task"
        target_app = _get_str(args, "target_app") or "active window"
        max_clicks = int(args.get("max_clicks") or 5)
        hits.append(
            RuleHit(
                "RULE-PILOT-TASK",
                "ASK",
                "Pilot task approval required",
                f'Approve Pilot task in "{target_app}" (up to {max_clicks} clicks): {goal[:120]}',
            )
        )
    elif action in _ALLOW_TOOLS:
        hits.append(
            RuleHit(
                "RULE-ALLOW-SAFE",
                "ALLOW",
                "Allowlisted safe tool",
                f'Allowed: "{action}" is a permitted low-risk tool.',
            )
        )
    elif action in _ASK_TOOLS:
        hits.append(
            RuleHit(
                "RULE-ASK-APPROVAL",
                "ASK",
                "Approval button required",
                f'Click Approve before running "{action}". (Voice or text cannot approve.)',
            )
        )

    return _resolve_verdict(hits, normalized_paths, injection_signals, secret_matches)


# ---------------------------------------------------------------------------
# Pilot task approval helpers (separate-ASK & single-use 5-click grants)
# ---------------------------------------------------------------------------

_SEPARATE_ASK_LABEL_RE = re.compile(
    r"\b(send|sent|delete|remove|erase|format|uninstall|install|post|publish|submit|"
    r"buy|pay|purchase|order|checkout|confirm\s+order|place\s+order|transfer|wire|"
    r"reply|tweet|comment|share|empty\s+trash|recycle\s+bin|sign\s+out|log\s+out|"
    r"factory\s+reset|reset\s+pc)\b",
    re.I,
)
_SEPARATE_ASK_KEYS = frozenset(
    {
        "delete",
        "del",
        "shift+delete",
        "shift+del",
        "ctrl+shift+delete",
        "ctrl+shift+del",
        "ctrl+alt+delete",
        "ctrl+alt+del",
        "alt+f4",
        "ctrl+enter",
        "ctrl+return",
    }
)
_CHAT_OR_MAIL_APP_RE = re.compile(
    r"\b(mail|outlook|gmail|thunderbird|whatsapp|telegram|discord|slack|teams|"
    r"messages?|chat|messenger|signal|twitter|x\.com|reddit|linkedin|facebook|"
    r"instagram|edge|chrome|firefox|brave|browser)\b",
    re.I,
)
_UNCLEAR_TARGETS = frozenset(
    {
        "",
        "it",
        "this",
        "that",
        "here",
        "there",
        "button",
        "link",
        "icon",
        "item",
        "option",
        "element",
        "control",
        "something",
        "anything",
        "unknown",
        "ok",
        "yes",
        "confirm",
        "proceed",
        "continue",
    }
)


def _norm_key_combo(keys: str) -> str:
    parts = [p.strip().lower() for p in re.split(r"\+", keys or "") if p.strip()]
    aliases = {"control": "ctrl", "del": "delete", "return": "enter"}
    parts = [aliases.get(p, p) for p in parts]
    mods = sorted(p for p in parts if p in ("ctrl", "alt", "shift", "win", "meta"))
    rest = [p for p in parts if p not in ("ctrl", "alt", "shift", "win", "meta")]
    return "+".join(mods + rest)


def requires_separate_ask(
    action: str, args: dict[str, Any], *, goal: str = ""
) -> str | None:
    """Return a reason if *action* must ask separately even inside an approved Pilot task."""
    if not isinstance(args, dict):
        return "Malformed action arguments."
    app = str(args.get("app") or "").strip()
    if action in ("desktop_click", "desktop_point", "desktop_type", "desktop_keys"):
        if not app:
            return "Target window is unclear."
        if "pencil" in app.casefold() and "pencil" not in (goal or "").casefold():
            return "Target window appears to be Pencil itself."
    if action == "desktop_click":
        raw_name = str(args.get("name") or "").strip()
        raw_id = args.get("id")
        if not raw_name and raw_id is None:
            return "Click target is unclear."
        if raw_name and _SEPARATE_ASK_LABEL_RE.search(raw_name):
            return f'Action "{raw_name}" may send, delete, buy, install, or submit.'
        if raw_name and raw_name.casefold() in _UNCLEAR_TARGETS:
            return f'Click target "{raw_name}" is unclear.'
    elif action == "desktop_point":
        target = str(args.get("target") or "").strip()
        if not target or target.casefold() in _UNCLEAR_TARGETS:
            return f'Click target "{target or "(empty)"}" is unclear.'
        if _SEPARATE_ASK_LABEL_RE.search(target):
            return f'Action "{target}" may send, delete, buy, install, or submit.'
    elif action == "desktop_keys":
        combo = _norm_key_combo(str(args.get("keys") or ""))
        if combo in _SEPARATE_ASK_KEYS:
            return f'Key combo "{combo}" may delete, submit, or close something.'
        if combo == "enter" and _CHAT_OR_MAIL_APP_RE.search(app):
            return f'Pressing Enter in "{app}" may send or submit.'
    elif action == "desktop_type":
        text = str(args.get("text") or "")
        if not text:
            return "Text to type is empty."
    return None


@dataclass
class PilotTaskGrant:
    id: str
    conv: str
    goal: str
    target_app: str
    max_clicks: int = 5
    clicks_used: int = 0
    created_at: float = 0.0
    expires_at: float = 0.0
    cancelled: bool = False


# ---------------------------------------------------------------------------
# Audit log & single-use button-only approval queue
# ---------------------------------------------------------------------------

@dataclass
class PendingApproval:
    id: str
    conv: str
    tool: str
    args: dict[str, Any]
    redacted_args: dict[str, Any]
    verdict: Verdict
    said: str
    source: InputSourceType
    created_at: float
    expires_at: float
    status: Literal["pending", "approved", "denied", "blocked", "expired"] = "pending"
    result: str = ""
    runner: Callable[[], str] | None = None
    kind: Literal["tool", "pilot_task"] = "tool"
    goal: str = ""
    target_app: str = ""
    planned_steps: list[str] = field(default_factory=list)
    max_clicks: int = 0

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "conv": self.conv,
            "tool": self.tool,
            "args": self.redacted_args,
            "decision": self.verdict.decision,
            "primary_reason": self.verdict.primary_reason,
            "rule_ids": [h.rule_id for h in self.verdict.hits],
            "created_at": self.created_at,
            "expires_at": self.expires_at,
            "status": self.status,
            "result": self.result,
            "kind": self.kind,
            "goal": self.goal,
            "target_app": self.target_app,
            "planned_steps": list(self.planned_steps),
            "max_clicks": self.max_clicks,
        }


class FirewallStore:
    """Thread-safe pending ASK queue (single-use button approval) and audit log."""

    def __init__(self, *, ttl_s: float = 180.0, max_log: int = 200) -> None:
        self.ttl_s = ttl_s
        self._lock = threading.Lock()
        self._pending: dict[str, PendingApproval] = {}
        self._grants: dict[str, PilotTaskGrant] = {}
        self._log: collections.deque[dict[str, Any]] = collections.deque(maxlen=max_log)

    def grant_pilot_task(
        self,
        *,
        conv: str,
        goal: str,
        target_app: str,
        max_clicks: int = 5,
        ttl_s: float | None = None,
    ) -> PilotTaskGrant:
        now = time.time()
        grant = PilotTaskGrant(
            id=uuid.uuid4().hex[:12],
            conv=conv,
            goal=goal,
            target_app=target_app,
            max_clicks=max(1, min(int(max_clicks), 5)),
            clicks_used=0,
            created_at=now,
            expires_at=now + (self.ttl_s if ttl_s is None else ttl_s),
        )
        with self._lock:
            self._grants[conv] = grant
        return grant

    def get_pilot_grant(self, conv: str) -> PilotTaskGrant | None:
        now = time.time()
        with self._lock:
            grant = self._grants.get(conv)
            if grant is None:
                return None
            if grant.cancelled or now >= grant.expires_at:
                del self._grants[conv]
                return None
            return grant

    def consume_pilot_click(self, conv: str) -> tuple[bool, int, int]:
        now = time.time()
        with self._lock:
            grant = self._grants.get(conv)
            if grant is None or grant.cancelled or now >= grant.expires_at:
                if grant is not None:
                    del self._grants[conv]
                return False, 0, 0
            if grant.clicks_used >= grant.max_clicks:
                return False, grant.clicks_used, grant.max_clicks
            grant.clicks_used += 1
            return True, grant.clicks_used, grant.max_clicks

    def cancel_pilot_grants(self, conv: str | None = None) -> int:
        with self._lock:
            if conv is not None:
                g = self._grants.pop(conv, None)
                if g is not None:
                    g.cancelled = True
                    return 1
                return 0
            count = len(self._grants)
            for g in self._grants.values():
                g.cancelled = True
            self._grants.clear()
            return count

    def record(
        self,
        *,
        conv: str,
        tool: str,
        args: dict[str, Any],
        verdict: Verdict,
        resolution: str,
        result: str = "",
        source: InputSourceType = "user",
    ) -> dict[str, Any]:
        entry = {
            "ts": time.time(),
            "time": dt.datetime.now().strftime("%H:%M:%S"),
            "conv": conv,
            "tool": tool,
            "args": redact_for_log(args),
            "source": source,
            "decision": verdict.decision,
            "rule_ids": [h.rule_id for h in verdict.hits],
            "reason": verdict.primary_reason,
            "resolution": resolution,
            "result": str(redact_for_log(result))[:300] if isinstance(result, str) else "",
        }
        with self._lock:
            self._log.appendleft(entry)
        return entry

    def recent_log(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._log)[: max(1, min(limit, 200))]

    def enqueue(
        self,
        *,
        conv: str,
        tool: str,
        args: dict[str, Any],
        verdict: Verdict,
        said: str = "",
        source: InputSourceType = "user",
        runner: Callable[[], str] | None = None,
        kind: Literal["tool", "pilot_task"] = "tool",
        goal: str = "",
        target_app: str = "",
        planned_steps: list[str] | None = None,
        max_clicks: int = 0,
    ) -> PendingApproval:
        if verdict.decision == "BLOCK":
            raise PermissionError("Refused to enqueue a BLOCK verdict for approval.")
        now = time.time()
        item = PendingApproval(
            id=uuid.uuid4().hex[:12],
            conv=conv,
            tool=tool,
            args=dict(args),
            redacted_args=redact_for_log(args),
            verdict=verdict,
            said=said,
            source=source,
            created_at=now,
            expires_at=now + self.ttl_s,
            runner=runner,
            kind=kind,
            goal=goal,
            target_app=target_app,
            planned_steps=list(planned_steps or []),
            max_clicks=max_clicks,
        )
        with self._lock:
            self._expire_locked(now)
            self._pending[item.id] = item
        self.record(
            conv=conv,
            tool=tool,
            args=args,
            verdict=verdict,
            resolution="awaiting-button",
            source=source,
        )
        return item

    def _expire_locked(self, now: float) -> None:
        for item in list(self._pending.values()):
            if item.status == "pending" and now >= item.expires_at:
                item.status = "expired"
                del self._pending[item.id]

    def list_pending(self, conv: str | None = None) -> list[dict[str, Any]]:
        now = time.time()
        with self._lock:
            self._expire_locked(now)
            items = [
                item.to_public_dict()
                for item in self._pending.values()
                if item.status == "pending" and (conv is None or item.conv == conv)
            ]
        return sorted(items, key=lambda d: d["created_at"])

    def has_pending(self, conv: str | None = None) -> bool:
        return bool(self.list_pending(conv))

    def approve_by_button(
        self,
        approval_id: str,
        *,
        workspace_root: str = WORKSPACE_ROOT,
    ) -> tuple[str, dict[str, Any]]:
        """Single-use button approval: pops the item, re-evaluates policy, then runs once."""
        now = time.time()
        with self._lock:
            item = self._pending.pop(approval_id, None)
        if item is None:
            raise KeyError("Approval request not found, expired, or already used.")
        if now >= item.expires_at:
            item.status = "expired"
            self.record(
                conv=item.conv,
                tool=item.tool,
                args=item.args,
                verdict=item.verdict,
                resolution="expired",
                source=item.source,
            )
            raise TimeoutError("Approval request expired.")

        # Re-evaluate deterministically right before executing so BLOCK can never run.
        fresh = evaluate_tool_call(
            ToolCall(item.tool, item.args),
            InputContext(source=item.source, label=item.source, text=item.said),
            workspace_root=workspace_root,
        )
        if fresh.decision == "BLOCK":
            item.status = "blocked"
            self.record(
                conv=item.conv,
                tool=item.tool,
                args=item.args,
                verdict=fresh,
                resolution="recheck-blocked",
                source=item.source,
            )
            raise PermissionError(fresh.primary_reason)

        item.status = "approved"
        result = item.runner() if item.runner is not None else "Approved (no runner)."
        item.result = str(result)
        self.record(
            conv=item.conv,
            tool=item.tool,
            args=item.args,
            verdict=fresh,
            resolution="approved",
            result=item.result,
            source=item.source,
        )
        return item.result, item.to_public_dict()

    def deny_by_button(self, approval_id: str) -> dict[str, Any]:
        with self._lock:
            item = self._pending.pop(approval_id, None)
        if item is None:
            raise KeyError("Approval request not found, expired, or already used.")
        item.status = "denied"
        item.result = "Denied by user button."
        self.record(
            conv=item.conv,
            tool=item.tool,
            args=item.args,
            verdict=item.verdict,
            resolution="denied",
            result=item.result,
            source=item.source,
        )
        return item.to_public_dict()

    def clear(self) -> None:
        with self._lock:
            self._pending.clear()
            self._grants.clear()
            self._log.clear()


STORE = FirewallStore()


def is_awaiting_approval(result: str) -> bool:
    return isinstance(result, str) and result.startswith("AWAITING_APPROVAL:")


def is_blocked(result: str) -> bool:
    return isinstance(result, str) and result.startswith("BLOCKED:")
