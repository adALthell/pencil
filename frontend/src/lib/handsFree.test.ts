// MODIFIED FOR PENCIL: updated wake-phrase hint test and added "Wake up Pencil" + 20s follow-up tests.
import { describe, expect, it } from 'vitest';

import { FOLLOW_UP_MS, hasWakePhrase, shouldAutoStartMic, stripWakePhrase, transcriptStandbyHint } from './handsFree';

describe('shouldAutoStartMic', () => {
  const ready = {
    autoListen: true,
    tourOpen: false,
    onPhone: false,
    alreadyAttempted: false,
    micActive: false,
  };

  it('starts the mic when hands-free is enabled and nothing blocks it', () => {
    expect(shouldAutoStartMic(ready)).toBe(true);
  });

  it('stays off when hands-free is disabled', () => {
    expect(shouldAutoStartMic({ ...ready, autoListen: false })).toBe(false);
  });

  it('waits until the onboarding tour is closed', () => {
    expect(shouldAutoStartMic({ ...ready, tourOpen: true })).toBe(false);
  });

  it('does not auto-start on mobile phone view', () => {
    expect(shouldAutoStartMic({ ...ready, onPhone: true })).toBe(false);
  });

  it('does not re-start after the user already stopped it this session', () => {
    expect(shouldAutoStartMic({ ...ready, alreadyAttempted: true })).toBe(false);
  });

  it('skips when the microphone is already active', () => {
    expect(shouldAutoStartMic({ ...ready, micActive: true })).toBe(false);
  });
});

describe('transcriptStandbyHint', () => {
  it('explains Space and Hands-free when hands-free is off', () => {
    const hint = transcriptStandbyHint(false, false);
    expect(hint).toContain('Space');
    expect(hint).toContain('Hands-free');
  });

  it('tells the user they can speak anytime when hands-free is on without wake word', () => {
    const hint = transcriptStandbyHint(true, false);
    expect(hint).toContain('Hands-free is on');
    expect(hint).toContain('without pressing Space');
  });

  it('reminds the user to say Wake up Pencil when wake word is also enabled', () => {
    const hint = transcriptStandbyHint(true, true);
    expect(hint).toContain('Hands-free is on');
    expect(hint).toContain('Wake up Pencil');
  });
});

describe('Pencil wake phrase', () => {
  it('uses a 20-second follow-up window', () => {
    expect(FOLLOW_UP_MS).toBe(20_000);
  });

  it('matches "Wake up Pencil" and common STT spellings', () => {
    for (const phrase of [
      'Wake up Pencil',
      'wake up, pencil!',
      'Hey wake up Pencil, what time is it?',
      'Okay wake up pensil',
      'wake up pen sill open chrome',
      'wake up pencile.',
    ]) {
      expect(hasWakePhrase(phrase), phrase).toBe(true);
    }
  });

  it('rejects bare "Pencil", unrelated speech, and lookalikes', () => {
    for (const phrase of [
      'Pencil',
      'Hey Pencil, what time is it?',
      'I need a pencil',
      'pencil case',
      'wake up',
      'wake up cancel',
      'wake up stencil',
      'wake up the kids and grab a pencil',
    ]) {
      expect(hasWakePhrase(phrase), phrase).toBe(false);
    }
  });

  it('strips the wake phrase cleanly to isolate the command', () => {
    expect(stripWakePhrase('Wake up Pencil, what time is it?')).toBe('what time is it?');
    expect(stripWakePhrase('Hey, wake up pencil!')).toBe('');
  });
});
