"""Ultron's voice: quick to start, without redoing what it says often.

MODIFIED FOR PENCIL: added tests for British female Edge voice and metallic FX off by default.
"""

import numpy as np
import pytest

from ultron import ultron_voice as v

SR = 24000


def test_trim_leaves_a_breath_around_the_words():
    words = np.full(SR, 0.5, np.float32)
    quiet = np.zeros(SR // 2, np.float32)
    out = v.trim(np.concatenate([quiet, words, quiet]), SR)
    assert len(out) / SR == pytest.approx(1.23, abs=0.01)
    assert len(v.trim(quiet, SR)) == len(quiet)  # nothing said: nothing to cut


def test_only_short_lines_are_kept(monkeypatch):
    made = []

    def synth(text, voice):
        made.append(text)
        return np.zeros(4, np.float32), SR

    monkeypatch.setattr(v, "_synth", synth)
    v._short.cache_clear()
    for text in ("Done.", "Done.", "long " * 20, "long " * 20):
        v.synth(text)
    v._short.cache_clear()
    assert made == ["Done.", "long " * 20, "long " * 20]


def test_pencil_voice_defaults_british_female_clean():
    assert v.VOICE == "en-GB-HollieNeural"
    assert v.PITCH == "+0Hz"
    tone = np.sin(2 * np.pi * 220 * np.arange(SR) / SR).astype(np.float32) * 0.5
    assert np.allclose(v.fx(tone, SR), tone)
    assert not np.allclose(v.fx(tone, SR, 1.0), tone)
