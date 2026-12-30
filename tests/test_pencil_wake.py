"""Tests for Pencil's wake phrase ("Wake up Pencil") and 20-second follow-up window.

New test module added for Pencil.
"""

from __future__ import annotations

import json

import pytest

from ultron import ultron_desktop


@pytest.mark.parametrize(
    "phrase",
    [
        "Wake up Pencil",
        "wake up, pencil!",
        "Hey wake up Pencil, what time is it?",
        "Okay, wake up pensil.",
        "wake up pen sill open chrome",
        "wake up pencile",
    ],
)
def test_wake_phrase_matches(phrase: str) -> None:
    assert ultron_desktop._WAKE_ANY.search(phrase), f"expected match: {phrase!r}"


@pytest.mark.parametrize(
    "phrase",
    [
        "Pencil",
        "Hey Pencil, what time is it?",
        "I need a pencil",
        "pencil case",
        "wake up",
        "wake up cancel",
        "wake up stencil",
        "wake up pixel",
        "wake up the kids and grab a pencil",
        "cancel",
        "Ultron, what time is it?",
    ],
)
def test_wake_phrase_rejects_non_wake_speech(phrase: str) -> None:
    assert not ultron_desktop._WAKE_ANY.search(phrase), f"unexpected match: {phrase!r}"


def test_wake_prefix_strips_wake_phrase() -> None:
    assert (
        ultron_desktop._WAKE_PREFIX.sub("", "Wake up Pencil, what's the time?").strip()
        == "what's the time?"
    )
    assert ultron_desktop._WAKE_PREFIX.sub("", "Hey, wake up, pensil!").strip() == ""


def test_default_follow_up_is_twenty_seconds() -> None:
    assert ultron_desktop._DEFAULTS["follow_up_s"] == 20


def test_legacy_8s_follow_up_migrates_to_20s(tmp_path, monkeypatch) -> None:
    cfg = tmp_path / "desktop.json"
    cfg.write_text(json.dumps({"follow_up_s": 8, "listening": True}), encoding="utf-8")
    monkeypatch.setattr(ultron_desktop, "SETTINGS", cfg)
    loaded = ultron_desktop.load_settings()
    assert loaded["follow_up_s"] == 20
    assert loaded["pencil_wake"] == 1


def test_explicit_follow_up_after_migration_is_preserved(tmp_path, monkeypatch) -> None:
    cfg = tmp_path / "desktop.json"
    cfg.write_text(
        json.dumps({"follow_up_s": 12, "pencil_wake": 1}), encoding="utf-8"
    )
    monkeypatch.setattr(ultron_desktop, "SETTINGS", cfg)
    assert ultron_desktop.load_settings()["follow_up_s"] == 12
