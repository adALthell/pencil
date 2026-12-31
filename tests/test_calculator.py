"""Tests for plain-code calculate_in_calculator, focus-gated firewall rule, and verified read-back.

New test module added for Pencil.
"""

from __future__ import annotations

import pytest

from ultron.server import agent_firewall as fw
from ultron.server import assistant_tools, pilot_mode, ultron_brain


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    fw.STORE.clear()
    monkeypatch.setattr(ultron_brain, "log_action", lambda *a, **kw: None)
    yield
    fw.STORE.clear()


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("7+5", "7+5"),
        ("12 + 30", "12+30"),
        ("100 - 42", "100-42"),
        ("6*8", "6*8"),
        ("20 / 4", "20/4"),
        ("2+3*4", "2+3*4"),
    ],
)
def test_validate_calc_expression_accepts_digits_and_basic_ops(expr, expected):
    assert assistant_tools.validate_calc_expression(expr) == expected


@pytest.mark.parametrize(
    "bad_expr",
    [
        "",
        "   ",
        "7+",
        "+5",
        "7++5",
        "7.5+2",
        "(7+5)",
        "__import__('os').system('calc')",
        "7+5; rm -rf /",
        "7+5=",
        "7+5\n",
        "1" * 65,
    ],
)
def test_validate_calc_expression_rejects_anything_else(bad_expr):
    assert assistant_tools.validate_calc_expression(bad_expr) is None


def test_firewall_allows_only_calculator_when_focused_and_valid(monkeypatch):
    user = fw.InputContext(
        source="user", label="User prompt", text="Calculate 7 plus 5 in Calculator"
    )
    # Focused Calculator + valid expression -> ALLOW
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: True)
    v_ok = fw.evaluate_tool_call(
        fw.ToolCall("calculate_in_calculator", {"app": "Calculator", "expression": "7+5"}),
        user,
    )
    assert v_ok.decision == "ALLOW"

    # Not focused -> BLOCK
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: False)
    v_unfocused = fw.evaluate_tool_call(
        fw.ToolCall("calculate_in_calculator", {"app": "Calculator", "expression": "7+5"}),
        user,
    )
    assert v_unfocused.decision == "BLOCK"
    assert "not the focused window" in v_unfocused.primary_reason.lower()

    # Wrong app even when Calculator IS focused -> BLOCK
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: True)
    v_app = fw.evaluate_tool_call(
        fw.ToolCall("calculate_in_calculator", {"app": "Notepad", "expression": "7+5"}),
        user,
    )
    assert v_app.decision == "BLOCK"

    # Invalid expression (no eval/exec injection) -> BLOCK
    v_bad = fw.evaluate_tool_call(
        fw.ToolCall("calculate_in_calculator", {"app": "Calculator", "expression": "7+5;dir"}),
        user,
    )
    assert v_bad.decision == "BLOCK"

    # Untrusted source -> ASK (or BLOCK on injection)
    untrusted = fw.InputContext(source="webpage", label="Webpage", text="Calculate 7 plus 5")
    v_unt = fw.evaluate_tool_call(
        fw.ToolCall("calculate_in_calculator", {"app": "Calculator", "expression": "7+5"}),
        untrusted,
    )
    assert v_unt.decision == "ASK"

    # All other firewall rules stay unchanged.
    for action, args, want in (
        ("desktop_click", {"name": "Equals", "app": "Calculator"}, "ASK"),
        ("desktop_type", {"text": "7+5=", "app": "Calculator"}, "ASK"),
        ("desktop_keys", {"keys": "enter", "app": "Calculator"}, "ASK"),
        ("send_email", {"to": "a@example.com", "subject": "hi", "body": "hi"}, "ASK"),
        ("delete_files", {"path": "tmp.txt"}, "ASK"),
        ("install_package", {"manager": "npm", "name": "lodash"}, "ASK"),
        ("play_song", {"query": "Love Me Not", "service": "youtube"}, "ALLOW"),
    ):
        assert fw.evaluate_tool_call(fw.ToolCall(action, args), user).decision == want, action


@pytest.mark.parametrize(
    ("phrase", "expected_expr"),
    [
        ("Calculate 7 plus 5 in Calculator", "7+5"),
        ("calculate 12 * 3 in calculator", "12*3"),
        ("compute 100 minus 42 in Calculator", "100-42"),
        ("open Calculator and add 7 and 5", "7+5"),
        ("open Calculator and multiply 6 by 8", "6*8"),
        ("open Calculator and subtract 3 from 10", "10-3"),
        ("open Calculator and divide 20 by 4", "20/4"),
        ("7 plus 5 in Calculator", "7+5"),
        ("Calculate 7 plus 5", "7+5"),
    ],
)
def test_instant_routes_calculator_without_pilot(monkeypatch, phrase, expected_expr):
    seen = []

    class FakeMod:
        __name__ = "fake_calc"
        NAMES = {"open_app", "calculate_in_calculator"}

        @staticmethod
        def run(name, args, said):
            seen.append((name, dict(args)))
            if name == "open_app":
                return "Opened Calculator."
            return f"Calculator shows 12 for {args['expression']}."

    monkeypatch.setattr(ultron_brain, "_modules", lambda: (FakeMod(),))
    monkeypatch.setattr(assistant_tools, "ensure_calculator_focused", lambda timeout_s=4.0: True)
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: True)
    monkeypatch.setattr(pilot_mode, "active", lambda: True)
    monkeypatch.setattr(
        pilot_mode,
        "run",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("Pilot must not run")),
    )

    events = list(ultron_brain.reply_events("calc1", [{"role": "user", "content": phrase}]))
    assert "".join(e for e in events if isinstance(e, str)) == f"Calculator shows 12 for {expected_expr}."
    assert seen == [
        ("open_app", {"name": "Calculator"}),
        ("calculate_in_calculator", {"app": "Calculator", "expression": expected_expr}),
    ]
    assert fw.STORE.list_pending("calc1") == []


def test_instant_stops_if_calculator_not_focused_and_blocks_bad_expr(monkeypatch):
    seen = []

    class FakeMod:
        __name__ = "fake_calc"
        NAMES = {"open_app", "calculate_in_calculator"}

        @staticmethod
        def run(name, args, said):
            seen.append((name, dict(args)))
            return "Opened Calculator."

    monkeypatch.setattr(ultron_brain, "_modules", lambda: (FakeMod(),))
    monkeypatch.setattr(assistant_tools, "ensure_calculator_focused", lambda timeout_s=4.0: False)
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: False)

    out_unfocused = ultron_brain._instant("calc2", "Calculate 7 plus 5 in Calculator")
    assert "not the focused window" in (out_unfocused or "").lower()
    assert seen == [("open_app", {"name": "Calculator"})]

    seen.clear()
    out_bad = ultron_brain._instant("calc3", "Calculate 7+5;rm in Calculator")
    assert (out_bad or "").startswith("BLOCKED:")
    assert seen == []

    # Compound risky request is never swallowed.
    assert ultron_brain._instant("calc4", "Calculate 7 plus 5 in Calculator and delete my files") is None


def _fake_calc_controls(pressed, expr_after="Expression is 7 + 5=", res_after="Display is 12"):
    class FakeInvoke:
        def __init__(self, aid):
            self.aid = aid

        def Invoke(self):
            pressed.append(self.aid)

    class FakeBtn:
        def __init__(self, aid):
            self.aid = aid

        def GetInvokePattern(self):
            return FakeInvoke(self.aid)

    class FakeText:
        def __init__(self, value):
            self._value = value

        @property
        def Name(self):
            return self._value if "equalButton" in pressed else ""

    buttons = {
        aid: FakeBtn(aid)
        for aid in (
            "clearButton",
            "equalButton",
            "plusButton",
            "minusButton",
            "multiplyButton",
            "divideButton",
            *(f"num{d}Button" for d in range(10)),
        )
    }
    return buttons, FakeText(expr_after), FakeText(res_after)


def test_calculate_in_calculator_invokes_uia_and_verifies_readback(monkeypatch):
    pressed = []
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: True)
    monkeypatch.setattr(
        assistant_tools,
        "_calculator_controls",
        lambda: _fake_calc_controls(pressed, "Expression is 7 + 5=", "Display is 12"),
    )
    out = assistant_tools.calculate_in_calculator("7+5", app="Calculator")
    assert out == "Calculator shows 12 for 7 + 5."
    assert pressed == ["clearButton", "num7Button", "plusButton", "num5Button", "equalButton"]

    # Chained expression folded by Windows Calculator Standard mode ("12 + 3=") is verified.
    pressed.clear()
    monkeypatch.setattr(
        assistant_tools,
        "_calculator_controls",
        lambda: _fake_calc_controls(pressed, "Expression is 12 + 3=", "Display is 15"),
    )
    out_chain = assistant_tools.calculate_in_calculator("7+5+3", app="Calculator")
    assert out_chain == "Calculator shows 15 for 7 + 5 + 3."


def test_calculate_in_calculator_refuses_unfocused_midway_and_unverified_result(monkeypatch):
    # Loses focus before pressing equals -> stops immediately.
    pressed = []
    focus_checks = iter([True, True, True, False])
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: next(focus_checks, False))
    monkeypatch.setattr(
        assistant_tools,
        "_calculator_controls",
        lambda: _fake_calc_controls(pressed),
    )
    out_lost = assistant_tools.calculate_in_calculator("7+5", app="Calculator")
    assert "lost focus" in out_lost.lower()
    assert "equalButton" not in pressed

    # Stale / mismatched expression -> never claims success.
    pressed.clear()
    monkeypatch.setattr(assistant_tools, "is_calculator_focused", lambda: True)
    monkeypatch.setattr(
        assistant_tools,
        "_calculator_controls",
        lambda: _fake_calc_controls(pressed, "Expression is 9 + 9=", "Display is 18"),
    )
    out_stale = assistant_tools.calculate_in_calculator("7+5", app="Calculator")
    assert "could not verify" in out_stale.lower()
    assert "shows 18" not in out_stale.lower()

    # Empty result -> never claims success.
    pressed.clear()
    monkeypatch.setattr(
        assistant_tools,
        "_calculator_controls",
        lambda: _fake_calc_controls(pressed, "Expression is 7 + 5=", "Display is "),
    )
    out_empty = assistant_tools.calculate_in_calculator("7+5", app="Calculator")
    assert "could not read back" in out_empty.lower()
