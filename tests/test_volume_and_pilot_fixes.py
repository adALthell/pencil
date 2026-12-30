"""Regression tests for Bug 1 (exact volume + no fake Done) and Bug 2 (Pilot task approval & stops).

New test module added for Pencil.
"""

from __future__ import annotations

import json
import sys
import types

import pytest

from tests.desktop_fakes import fake_desktop_control
from ultron.server import agent_firewall as fw
from ultron.server import assistant_tools, pilot_mode, ultron_brain


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    fw.STORE.clear()
    ultron_brain._DRAFTS.clear()
    ultron_brain._FINAL.clear()
    pilot_mode._STOP_EVENT.clear()
    pilot_mode._STOP_REASON["why"] = ""
    pilot_mode.STATE.update(step=0, clicks_used=0, max_clicks=pilot_mode.MAX_CLICKS, status="")
    monkeypatch.setattr(ultron_brain, "log_action", lambda *a, **kw: None)
    yield
    fw.STORE.clear()
    ultron_brain._DRAFTS.clear()
    ultron_brain._FINAL.clear()
    pilot_mode._STOP_EVENT.clear()
    pilot_mode._STOP_REASON["why"] = ""


# -- Bug 1: exact volume regex + CoreAudio read-back --------------------------


@pytest.mark.parametrize(
    ("phrase", "expected"),
    [
        ("set volume to 40%", {"action": "set_volume", "level": 40}),
        ("increase volume to 65%", {"action": "set_volume", "level": 65}),
        ("raise the volume to 80 percent", {"action": "set_volume", "level": 80}),
        ("turn up the volume to 70%", {"action": "set_volume", "level": 70}),
        ("turn the volume down to 20%", {"action": "set_volume", "level": 20}),
        ("lower my system volume to 15", {"action": "set_volume", "level": 15}),
        ("reduce volume to 0%", {"action": "set_volume", "level": 0}),
        ("volume 120%", {"action": "set_volume", "level": 100}),
        ("increase volume by 10%", {"action": "volume_delta", "delta": 10}),
        ("turn the volume down by 15%", {"action": "volume_delta", "delta": -15}),
        ("what's my volume?", {"action": "get_volume"}),
        ("current volume", {"action": "get_volume"}),
    ],
)
def test_volume_instant_grammar_matches_exact_levels(monkeypatch, phrase, expected):
    called = []

    class FakeMedia:
        __name__ = "fake_media"
        NAMES = {"media_control"}

        @staticmethod
        def run(name, args, said):
            called.append((name, args))
            return "Volume is now 40%."

    monkeypatch.setattr(ultron_brain, "_modules", lambda: (FakeMedia(),))
    out = ultron_brain._instant("vol", phrase)
    assert out == "Volume is now 40%."
    assert called == [("media_control", expected)]


def test_volume_compound_command_does_not_match_instant(monkeypatch):
    called = []

    class FakeMedia:
        __name__ = "fake_media"
        NAMES = {"media_control"}

        @staticmethod
        def run(name, args, said):
            called.append((name, args))
            return "ok"

    monkeypatch.setattr(ultron_brain, "_modules", lambda: (FakeMedia(),))
    assert ultron_brain._instant("vol", "set volume to 40% and open chrome") is None
    assert called == []


def test_media_control_sets_reads_back_and_reports_real_volume(monkeypatch):
    state = {"level": 28, "muted": False}

    def fake_get():
        return state["level"], state["muted"]

    def fake_set(level: int):
        # Simulate hardware/OS reporting a stepped value different from requested.
        state["level"] = max(0, min(100, int(level))) - 1 if level == 63 else max(0, min(100, int(level)))
        state["muted"] = False
        return state["level"], state["muted"]

    def fake_mute(muted: bool | None = None):
        state["muted"] = (not state["muted"]) if muted is None else muted
        return state["level"], state["muted"]

    monkeypatch.setattr(assistant_tools, "get_system_volume", fake_get)
    monkeypatch.setattr(assistant_tools, "set_system_volume", fake_set)
    monkeypatch.setattr(assistant_tools, "set_system_mute", fake_mute)

    out_set = assistant_tools.run("media_control", {"action": "set_volume", "level": 63}, "")
    assert "62%" in out_set and "63%" not in out_set and state["level"] == 62

    out_delta = assistant_tools.run("media_control", {"action": "volume_delta", "delta": -12}, "")
    assert "50%" in out_delta and state["level"] == 50

    out_get = assistant_tools.run("media_control", {"action": "get_volume"}, "")
    assert "50%" in out_get

    out_mute = assistant_tools.run("media_control", {"action": "mute"}, "")
    assert out_mute.startswith("Muted") and state["muted"] is True

    monkeypatch.setattr(
        assistant_tools,
        "set_system_volume",
        lambda lvl: (_ for _ in ()).throw(RuntimeError("audio device offline")),
    )
    err = assistant_tools.run("media_control", {"action": "set_volume", "level": 40}, "")
    assert "40%" not in err or "could" in err.lower()
    assert "done" not in err.lower()
    assert "audio device offline" in err


def test_reply_events_never_claims_done_without_tool_success(monkeypatch):
    # Two LLM responses claiming fake completion with zero tool calls -> guarded refusal.
    replies = iter(
        [
            {"content": "Sure, I have set the volume to 50%.", "tool_calls": []},
            {"content": "Done. The volume is now 50%.", "tool_calls": []},
        ]
    )

    def fake_stream(convo, own_browser, effort=None):
        return next(replies)
        yield  # pragma: no cover

    monkeypatch.setattr(ultron_brain, "_chat_stream", fake_stream)
    events = list(
        ultron_brain.reply_events(
            "no-fake", [{"role": "user", "content": "set the speaker loudness somehow"}]
        )
    )
    text = "".join(e for e in events if isinstance(e, str))
    assert "could not confirm" in text.lower()
    assert "set the volume to 50%" not in text.lower()
    assert "nothing was marked done." in text.lower()


def test_reply_events_does_not_treat_failed_tool_as_success(monkeypatch):
    class FailingMod:
        __name__ = "fake_fail"
        NAMES = {"media_control"}

        @staticmethod
        def run(name, args, said):
            return "I couldn't change the volume (endpoint missing)."

    monkeypatch.setattr(ultron_brain, "_modules", lambda: (FailingMod(),))
    replies = iter(
        [
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "1",
                        "function": {
                            "name": "media_control",
                            "arguments": json.dumps({"action": "play_pause"}),
                        },
                    }
                ],
            },
            {"content": "Done.", "tool_calls": []},
            {"content": "All done!", "tool_calls": []},
        ]
    )

    def fake_stream(convo, own_browser, effort=None):
        return next(replies)
        yield  # pragma: no cover

    monkeypatch.setattr(ultron_brain, "_chat_stream", fake_stream)
    events = list(
        ultron_brain.reply_events(
            "fail-tool", [{"role": "user", "content": "toggle my media playback please"}]
        )
    )
    text = "".join(e for e in events if isinstance(e, str))
    assert "could not confirm" in text.lower()
    assert "all done" not in text.lower()


# -- Bug 2: Pilot task approval, 5-click cap, separate ASK, BLOCK, stops ------


class _FakeStop:
    def __init__(self, corner_after: int | None = None):
        self._why = ""
        self.quiet_until = 0.0
        self.cursor = None
        self._n = 0
        self._corner_after = corner_after

    @property
    def why(self) -> str:
        if self._why:
            return self._why
        if pilot_mode._STOP_EVENT.is_set():
            return pilot_mode._STOP_REASON["why"] or "You pressed Stop."
        return ""

    @why.setter
    def why(self, v: str) -> None:
        self._why = v

    def mark(self) -> None:
        pass

    def moved(self) -> bool:
        self._n += 1
        if self._corner_after is not None and self._n >= self._corner_after:
            self._why = "Mouse moved to a screen corner, so I stopped."
            return True
        return bool(self.why)

    def close(self) -> None:
        pass


def _fake_pilot_env(monkeypatch, model_replies: list[str], *, window: str = "Google Chrome"):
    fake_desktop_control(monkeypatch, types.SimpleNamespace(GLIDE=False))
    monkeypatch.setattr(pilot_mode, "_Stop", _FakeStop)
    it = iter(model_replies)
    monkeypatch.setattr(pilot_mode, "_stream", lambda msgs: iter([next(it)]))
    calls: list[tuple[str, dict]] = []

    def run_tool(conv, name, args, said=""):
        calls.append((name, dict(args)))
        if name == "desktop_elements":
            return json.dumps({"window": window, "elements": ["#1 Button Extensions", "#2 Button Profile"]})
        if name == "desktop_click":
            return f"Clicked {args.get('name') or args.get('id')} in {args.get('app')}."
        return "ok"

    return calls, run_tool


def test_pilot_task_approval_executes_approved_click_and_continues(monkeypatch):
    calls, run_tool = _fake_pilot_env(
        monkeypatch,
        [
            'click "Extensions"\nclick "Profile"\n',
            'done "Opened profile."',
        ],
    )
    said = list(
        pilot_mode.run(
            "p1",
            "click extensions and my profile",
            run_tool,
            require_task_approval=True,
            sync_continue=True,
        )
    )
    assert "review the steps" in said[0].lower()
    assert [c for c in calls if c[0] == "desktop_click"] == []

    pending = fw.STORE.list_pending("p1")
    assert len(pending) == 1
    card = pending[0]
    assert card["kind"] == "pilot_task"
    assert card["goal"] == "click extensions and my profile"
    assert card["target_app"] == "Google Chrome"
    assert card["max_clicks"] == 5
    assert len(card["planned_steps"]) == 2

    res, item = fw.STORE.approve_by_button(card["id"])
    assert item["status"] == "approved"
    assert "Clicked Extensions in Google Chrome." in res
    clicks = [c for c in calls if c[0] == "desktop_click"]
    assert clicks == [
        ("desktop_click", {"name": "Extensions", "app": "Google Chrome"}),
        ("desktop_click", {"name": "Profile", "app": "Google Chrome"}),
    ]
    assert pilot_mode.STATE["clicks_used"] == 2


def test_pilot_enforces_five_click_limit(monkeypatch):
    calls, run_tool = _fake_pilot_env(
        monkeypatch,
        [
            'click "One"\nclick "Two"\nclick "Three"\nclick "Four"\nclick "Five"\n',
            'click "Six"\n',
        ],
    )
    list(
        pilot_mode.run(
            "p2",
            "click items",
            run_tool,
            require_task_approval=True,
            sync_continue=True,
        )
    )
    card = fw.STORE.list_pending("p2")[0]
    fw.STORE.approve_by_button(card["id"])
    clicks = [c for c in calls if c[0] == "desktop_click"]
    assert len(clicks) == 5
    assert "limit" in pilot_mode.STATE["status"].lower()


def test_pilot_separate_ask_for_send_delete_buy_submit_and_unclear(monkeypatch):
    for label in ("Send", "Delete", "Buy now", "Submit", "it", ""):
        reason = fw.requires_separate_ask(
            "desktop_click", {"name": label, "app": "Google Chrome"}, goal="do task"
        )
        assert reason is not None, f"Expected separate ask for {label!r}"

    # Risky step mid-plan must pause and queue a separate ASK card instead of auto-clicking.
    calls, run_tool = _fake_pilot_env(
        monkeypatch,
        ['click "Extensions"\nclick "Delete"\n'],
    )
    list(
        pilot_mode.run(
            "p3",
            "manage extensions",
            run_tool,
            require_task_approval=True,
            sync_continue=True,
        )
    )
    card = fw.STORE.list_pending("p3")[0]
    assert any("will ask separately" in s for s in card["planned_steps"])
    fw.STORE.approve_by_button(card["id"])

    clicks = [c[1]["name"] for c in calls if c[0] == "desktop_click"]
    assert clicks == ["Extensions"]
    sep_pending = fw.STORE.list_pending("p3")
    assert len(sep_pending) == 1
    assert sep_pending[0]["kind"] == "tool"
    assert sep_pending[0]["tool"] == "desktop_click"
    assert sep_pending[0]["args"]["name"] == "Delete"


def test_pilot_block_stays_blocked_and_never_enqueues_approval(monkeypatch):
    calls, run_tool = _fake_pilot_env(
        monkeypatch,
        ['type "sk-testFakeKey00000000000000"\n'],
    )
    said = list(
        pilot_mode.run(
            "p4",
            "paste note",
            run_tool,
            require_task_approval=True,
            sync_continue=True,
        )
    )
    assert said == ["I will not allow that."]
    assert fw.STORE.list_pending("p4") == []
    assert [c for c in calls if c[0] != "desktop_elements"] == []


def test_pilot_refuses_to_target_pencil_window_unless_requested(monkeypatch):
    calls, run_tool = _fake_pilot_env(
        monkeypatch,
        ['click "Approve"\n'],
        window="Pencil",
    )
    said = list(
        pilot_mode.run(
            "p5",
            "click settings in chrome",
            run_tool,
            require_task_approval=True,
            sync_continue=True,
        )
    )
    assert "unclear" in said[0].lower() or "pencil" in said[0].lower()
    assert fw.STORE.list_pending("p5") == []
    assert [c for c in calls if c[0] == "desktop_click"] == []


def test_pilot_stop_button_and_mouse_corner_emergency_stop(monkeypatch):
    # Mouse-to-corner math: armed outside corner, triggers inside 12px margin.
    bounds = (0, 0, 1920, 1080)
    assert pilot_mode._in_corner((0, 0), bounds) is True
    assert pilot_mode._in_corner((1915, 1075), bounds) is True
    assert pilot_mode._in_corner((960, 540), bounds) is False

    # Stop button event stops continuation immediately before second click.
    calls, base_run = _fake_pilot_env(
        monkeypatch,
        ['click "One"\nclick "Two"\n'],
    )

    def stopping_run_tool(conv, name, args, said=""):
        res = base_run(conv, name, args, said)
        if name == "desktop_click" and args.get("name") == "One":
            pilot_mode.request_stop("You pressed Stop.")
        return res

    list(
        pilot_mode.run(
            "p6",
            "click two",
            stopping_run_tool,
            require_task_approval=True,
            sync_continue=True,
        )
    )
    card = fw.STORE.list_pending("p6")[0]
    fw.STORE.approve_by_button(card["id"])
    assert [c[1]["name"] for c in calls if c[0] == "desktop_click"] == ["One"]
    assert "stop" in pilot_mode.STATE["status"].lower()


def test_brain_run_tool_honors_pilot_grant_and_caps_at_five_clicks(monkeypatch):
    executed = []

    class FakeDesk:
        __name__ = "fake_desk"
        NAMES = {"desktop_click", "desktop_point"}

        @staticmethod
        def run(name, args, said):
            executed.append((name, dict(args)))
            return f"Clicked {args.get('name') or args.get('target')}"

    monkeypatch.setattr(ultron_brain, "_modules", lambda: (FakeDesk(),))
    fw.STORE.grant_pilot_task(conv="g1", goal="browse", target_app="Google Chrome", max_clicks=5)

    for i in range(1, 6):
        out = ultron_brain._run_tool(
            "g1", "desktop_click", {"name": f"Tab {i}", "app": ""}, "browse"
        )
        assert out == f"Clicked Tab {i}"
        assert executed[-1][1]["app"] == "Google Chrome"

    # 6th click must require a fresh approval button click.
    out6 = ultron_brain._run_tool(
        "g1", "desktop_click", {"name": "Tab 6", "app": "Google Chrome"}, "browse"
    )
    assert out6.startswith("AWAITING_APPROVAL:")
    assert len(executed) == 5

    # Risky action still requires separate approval even if grant has clicks left.
    fw.STORE.grant_pilot_task(conv="g2", goal="browse", target_app="Google Chrome", max_clicks=5)
    out_send = ultron_brain._run_tool(
        "g2", "desktop_click", {"name": "Send", "app": "Google Chrome"}, "browse"
    )
    assert out_send.startswith("AWAITING_APPROVAL:")
    assert len(executed) == 5


def test_pilot_stop_endpoint_cancels_grants_and_sets_stop(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(ultron_brain.ultron_router)
    client = TestClient(app)

    fw.STORE.grant_pilot_task(conv="http1", goal="demo", target_app="Edge", max_clicks=5)
    r = client.post(
        "/v1/pencil/pilot/stop",
        json={},
        headers={"Origin": "http://localhost:5173"},
    )
    assert r.status_code == 200
    assert r.json()["stopped"] is True
    assert pilot_mode._STOP_EVENT.is_set()
    assert fw.STORE.get_pilot_grant("http1") is None
