// MODIFIED FOR PENCIL: ivory & antique-gold HUD, serif headings, single gold line centerpiece (flat/ripple/loop/deep-red ring on BLOCK), zero franchise assets, Agent Firewall Approve/Deny card, British voice & royal advisor tone, "Wake up Pencil" (20s follow-ups).
import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { useNavigate } from 'react-router';
import { BookOpen, ChevronDown, Crosshair, Eye, History, LayoutGrid, Mic, MicOff, Send, Settings2, Square, Trash2, X } from 'lucide-react';
import { authHeaders, fetchUltronDiagnostics, synthesizeSpeech, transcribeAudio } from '../lib/api';
import { cameraCommand, checkLink, fetchHistory, hub, hudListening, isSynced, listenOnce, loadLink, logTurn, LOOK_SAID, askedLook, lookCommand, onNativePhone, onPhone, onWebPhone, saveLink, setupLink, shownLook, speakNative, stopNative, type Cam, type PhoneLink } from '../lib/phone';
import { drawSphere, fire, makeMesh } from '../lib/neuralSphere';
import { awake, giveUp, playOut } from '../lib/awake';
import { isHindi, replyIn, replyLanguage } from '../lib/language';
import { isBargeIn, isPastEcho, shouldBargeIn, STOP_WORDS } from '../lib/echo';
import { afterReply, backoff, BANNER, isDown, type Refusal } from '../lib/refusal';
import { checkNoAudio, checkOwnerPcm, ignoredNote, isIgnoredNote, type Verdict } from '../lib/voiceCheck';
import { SupportBill } from '../components/SupportBill';
import { billDue, billShown, loadBill, type Bill } from '../lib/supportStats';
import { finishedPauseMs, firstClause, oneAtATime, onlyEnglish, ringSlice, soundsFinished, sttLanguage, toWav16k, type Ring } from '../lib/utterance';
import { FOLLOW_UP_MS, hasWakePhrase, shouldAutoStartMic, stripWakePhrase, transcriptStandbyHint } from '../lib/handsFree';
import { useSupporter } from '../lib/early';
import { checkKey, saveKey } from '../lib/license';
import { NeuralOrb } from '../lib/neuralOrb';
import { UltronTour, VOICE } from '../components/UltronTour';
import { PencilLine } from '../components/PencilLine';
import { PhoneHud, PilotAbout, PilotButton, useBack, type PilotCard, type Sheet } from '../components/PhoneHud';
import { notesSeen, unseenNotes, type Notes } from '../lib/releaseNotes';
import { PhoneSettings, pageBefore, WhatsNew, type SettingsPage } from '../components/PhoneSettings';
import { UpdateSheet, useUpdate } from '../components/PhoneUpdate';
import { LinkQr, PhoneScan } from '../components/PhoneLink';
import { PhoneSetup, type SetupStep } from '../components/PhoneSetup';
import { Tip } from '../components/Tip';
import { answer, cloudNames, errorText, forgetPcKeys, gemmaState, openKeyPage, pcKeys, routes as phoneRoutes, warmGemma, why } from '../lib/brain';
import { hydrateVault } from '../lib/vault';
import { parseCommand, runCommand } from '../lib/commands';
import { routineCommand } from '../lib/routines';
import { fly, pilotState, whenPilotReady } from '../lib/pilot';
import { lessons, parseTask, runTask } from '../lib/teach';
import { facts, HANDS_NOTE, HANDS_SAID, memoryCommand, memoryNote, recitesHands } from '../lib/skills';
import { PhoneVision } from '../components/PhoneVision';
import { IN_APP, VisionMode, visionFrame } from '../components/VisionMode';
import { OrbParams, demoFrame, resolveOrbState, splitStatusFrames, type BrainErrorDetail, type Effort, type OrbEvent, type OrbState } from '../lib/orbStates';
import { ErrorReportPanel } from '../components/ErrorReportPanel';
import type { ErrorReportInput } from '../lib/errorReport';

/**
 * Ultron voice mode — a holographic HUD around a reactive core.
 * Loop: listen (browser VAD) -> transcribe -> stream reply (OmniRoute cloud
 * combo, local model as backup) -> speak sentence by sentence -> listen.
 * Rings are SVG rotated by CSS (GPU, crisp at any DPI); the core is the v3
 * neural orb (WebGL, lib/neuralOrb.ts), with the classic canvas web as fallback.
 */

const REPO = 'github.com/codeWithNitish01/OpenUltron';
const INSTAGRAM = 'mrashwathama';

type Phase = 'idle' | 'listening' | 'thinking' | 'speaking';
type Look = 'orb' | 'humanoid';
type Line = { role: 'user' | 'ultron' | 'system'; text: string; meta?: string };

const ACCENTS = {
  gold: { label: 'Antique gold', c: '#a67c2e' },
  bronze: { label: 'Burnished bronze', c: '#8c6239' },
  ink: { label: 'Charcoal ink', c: '#2f2a24' },
  sage: { label: 'Royal sage', c: '#3d6b52' },
  navy: { label: 'Oxford navy', c: '#2c4263' },
  crimson: { label: 'Deep crimson', c: '#8b1e24' },
} as const;
type Accent = keyof typeof ACCENTS;

const KOKORO_VOICES = [
  ['bm_george', 'George — British male'],
  ['bm_lewis', 'Lewis — British male'],
  ['bf_emma', 'Emma — British female'],
  ['bf_isabella', 'Isabella — British female'],
  ['am_adam', 'Adam — American male'],
  ['am_michael', 'Michael — American male'],
  ['af_heart', 'Heart — American female'],
  ['af_bella', 'Bella — American female'],
] as const;

/** "bm_george": the second letter says male or female. Android's own voice follows it. */
const isMaleVoice = (id: string) => id[1] === 'm';

export type Settings = {
  accent: Accent;
  ears: 'browser' | 'whisper'; // browser = Edge/Chrome cloud recognition, live + fast
  lang: 'en-IN' | 'en-GB' | 'en-US' | 'hi-IN' | 'pt-BR' | 'es-ES' | 'it-IT';
  engine: 'ultron' | 'browser' | 'kokoro';
  browserVoice: string; // '' = best British voice available
  kokoroVoice: string;
  rate: number;
  model: 'ultron-free' | 'qwen3.5:2b';
  replyStyle: 'short' | 'detailed';
  callMe: string;
  creator: string; // used only on this PC, never sent to the cloud model
  autoListen: boolean; // start listening automatically without pressing Space
  wakeWord: boolean;
  sensitivity: number; // 1 (noisy room) .. 5 (quiet room)
  pauseMs: number; // silence that ends your sentence
  bargeIn: boolean; // talking while Ultron speaks interrupts it
  look: Look; // phone: what Ultron opens with; by voice or the button it changes until you close it
  orb: 'neural' | 'classic'; // neural = v3 particle orb (WebGL), classic = filament web
};

const DEFAULTS: Settings = {
  accent: 'gold',
  ears: 'browser',
  lang: 'en-IN',
  engine: 'ultron',
  browserVoice: '',
  kokoroVoice: 'bm_george',
  rate: 1.05,
  model: 'ultron-free',
  replyStyle: 'short',
  callMe: 'sir',
  creator: '',
  autoListen: false,
  wakeWord: false,
  sensitivity: 3,
  pauseMs: 1600,
  bargeIn: true,
  look: 'orb',
  orb: 'neural',
};

const LOCAL_MODEL = 'qwen3.5:2b';
const ONSET_MS = 120;
const MAX_UTTERANCE_MS = 20000;
const DRAFT_MS = 300; // this quiet: start writing the sentence down
const PRE_ROLL_S = 0.5; // audio kept from before the voice was noticed
const RING_S = MAX_UTTERANCE_MS / 1000 + 2;
const HISTORY_LIMIT = 12;
const FRESH_KEY = 'ultron.freshFrom'; // history before this (unix s) isn't sent to the model
const NEW_CHAT = /^\W*((?:wake\s+up\s+)?pencil\W+|ultron\W+)?(start (a )?)?(new|fresh) (conversation|chat)\W*$|^\W*((?:wake\s+up\s+)?pencil\W+|ultron\W+)?forget (this|our) (conversation|chat)\W*$/i;
// Saying just one of these while Ultron talks stops it, with no reply.
const LEARN_VOICE = /\b(learn|train on|record|set up|remember) my voice\b/i;
const THRESHOLDS = [0.035, 0.026, 0.018, 0.012, 0.008];

/** A sentence being written down; `finished` once it reads like a whole one. */
type Draft = { finished: boolean; heard: Promise<{ said: string; owner: Verdict }> };

/** Ask the server whether samples [from, to) of the ring are the owner talking.
 * Raw 16-bit PCM, no encoding: the check takes ~0.3 s. Fails open. Short clips go
 * to the server too: it refuses them while a yes is pending. */
async function isOwnerVoice(ring: Ring, from: number, to: number): Promise<Verdict> {
  const n = Math.min(Math.max(0, Math.floor(to - from)), ring.buf.length);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const v = ring.buf[(Math.floor(from) + i) % ring.buf.length];
    pcm[i] = Math.max(-1, Math.min(1, v)) * 32767;
  }
  return checkOwnerPcm(pcm, ring.rate);
}

/** Linux's WebKitGTK window and Android's WebView have no speechSynthesis. */
const HAS_BROWSER_VOICE = typeof speechSynthesis !== 'undefined';

function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem('ultron.settings') || '{}');
    // Migrate legacy OpenUltron theme settings once to Pencil's ivory & antique-gold default.
    if (saved.ultron !== 3) Object.assign(saved, { ultron: 3, engine: 'ultron', accent: 'gold', look: 'orb' });
    if (!(saved.accent in ACCENTS)) saved.accent = 'gold';
    // An older build saved the humanoid as an orb style; it is a separate look now.
    if (saved.orb !== 'neural' && saved.orb !== 'classic') delete saved.orb;
    // Phone, once: everyone starts with the neural orb, then chooses their own default in Settings.
    if (onPhone() && !saved.look) Object.assign(saved, { look: 'orb', orb: 'neural' });
    if (!HAS_BROWSER_VOICE && !onNativePhone() && saved.engine === 'browser') saved.engine = 'ultron'; // it would be silent
    return { ...DEFAULTS, ...saved };
  } catch {
    return DEFAULTS;
  }
}

/** brief: for Gemma on the phone, which reads its rules slowly and has no PC setup to explain. */
function systemPrompt(s: Settings, brief = false): string {
  const length =
    s.replyStyle === 'short'
      ? 'Reply in one to three short spoken sentences.'
      : 'Reply thoroughly but conversationally, in short spoken sentences.';
  const language = replyLanguage(s.lang, brief);
  if (brief)
    return (
      'You are Pencil, a royal advisor and personal AI assistant speaking out loud. ' +
      'Your tone is brief, polite, poised, and dignified. If an action is blocked, say exactly: "I will not allow that." ' +
      'Asked who you are or who made you, say exactly: I am Pencil, built on OpenUltron and OpenJarvis. Never call yourself Gemma. ' +
      `${language} ${length} No markdown, lists or emoji. ` +
      (s.callMe ? `Call the user "${s.callMe}" sometimes. ` : '') +
      `It is ${new Date().toLocaleString()}.`
    );
  return (
    'Your name is Pencil: a composed royal advisor and personal AI assistant speaking out loud. ' +
    'Keep every reply brief, polite, poised, and dignified. If an action is blocked, say exactly: "I will not allow that." ' +
    'Never call yourself Nemotron, Qwen, Gemma or any model name, and never mention NVIDIA, Google or who trained you. ' +
    'If asked who you are or who made you, say exactly: I am Pencil, built on OpenUltron and OpenJarvis. ' +
    // Without this it gave that line to every question about OmniRoute, models or speed.
    'Questions about your setup are not that question: say plainly that you run on free cloud models through OmniRoute, ' +
    'and if asked for something you have no tool for (like testing model speeds), say so in one sentence. ' +
    'Speech-to-text can mishear; if a request looks garbled, briefly ask the user to repeat it. ' +
    `${language} ${length} Never use markdown, lists, code blocks or emoji. ` +
    (s.callMe ? `Address the user as "${s.callMe}" occasionally. ` : '') +
    `The current time is ${new Date().toLocaleString()}.`
  );
}

function cleanForSpeech(text: string, creator = ''): string {
  const by = creator ? `created by ${creator}` : 'created by my creator';
  return text
    .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    // ponytail: Nemotron ignores persona prompts (verified against NVIDIA's API
    // directly), so rename it in the output. Swap models if this ever leaks.
    .replace(/\b(a |an )?(large )?language model (called |named )?Nemotron\b/gi, 'Pencil')
    .replace(/\bNemotron\b/gi, 'Pencil')
    .replace(/\b(a |an )?(large )?language model\b/gi, 'an Artificial Intelligence')
    .replace(/\b(trained|created|made|developed|built) by (the )?(researchers |team )?(from |at )?NVIDIA( researchers| team)?/gi, by)
    // Creator name is applied here, on this PC only; the cloud model never sees it.
    .replace(/\b(created |made |built )?by (your|my|the user's) creator\b/gi, by)
    .replace(/\bbuilt on Ultron\b/gi, by)
    .replace(/[*_#`>~]/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Yields content deltas (and the serving model) from an OpenAI-style SSE stream. */
async function* streamTokens(url: string, body: object, signal: AbortSignal, headers: HeadersInit = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`${url} → ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') return;
      try {
        const j = JSON.parse(data);
        if (j.error) throw new Error(j.error.message || 'stream error');
        const delta = j.choices?.[0]?.delta?.content;
        if (delta) yield { delta: delta as string };
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
    }
  }
}

/** Ultron's voice from the local server (deep neural voice + metallic effect). */
async function ultronSpeech(text: string, signal?: AbortSignal): Promise<Blob> {
  const r = await fetch(hub() + '/v1/ultron/speak', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ text: text.slice(0, 1500) }),
    signal,
  });
  if (!r.ok) throw new Error(`voice ${r.status}`);
  return r.blob();
}

function pickBrowserVoice(name: string): SpeechSynthesisVoice | undefined {
  if (!HAS_BROWSER_VOICE) return undefined;
  const voices = speechSynthesis.getVoices();
  if (name) return voices.find((v) => v.name === name);
  // Edge ships natural neural voices; prefer a British male, then any en-GB.
  return (
    voices.find((v) => /Ryan.*Natural|Thomas.*Natural/i.test(v.name)) ||
    voices.find((v) => /en-GB/i.test(v.lang) && /Natural/i.test(v.name)) ||
    voices.find((v) => /George|Ryan/i.test(v.name)) ||
    voices.find((v) => /en-GB/i.test(v.lang)) ||
    voices.find((v) => /^en/i.test(v.lang))
  );
}

export function UltronPage() {
  const navigate = useNavigate();
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // Web app without a key yet: open where the key goes.
  const [unpaired] = useState(() => onWebPhone() && !loadLink().key);
  const [showSettings, setShowSettings] = useState(unpaired);
  const [settingsPage, setSettingsPage] = useState<SettingsPage>(unpaired ? 'pc' : 'menu'); // phone
  // First run: the setup tour (step VOICE records the owner's voice). null = closed.
  const [tour, setTour] = useState<number | null>(() =>
    // The tour is about the PC (and records your voice in the browser): not on the phone.
    onPhone() || localStorage.getItem('ultron.toured') ? null : 0,
  );
  const tourRef = useRef(tour);
  // Phone, first run: choose what answers. Asked again only when nothing can.
  const [setup, setSetup] = useState<SetupStep | null>(() =>
    onNativePhone() && !localStorage.getItem('ultron.setup') && !loadLink().address && !cloudNames(loadLink()).length ? 'start' : null,
  );
  const [local, setLocal] = useState(false); // Gemma, on this phone, is answering
  const closeSetup = () => (localStorage.setItem('ultron.setup', '1'), setSetup(null));
  // Your month as a bill of zero, with room for a tip. On the PC it shows itself at times (billDue); a phone only shows it when asked.
  const [support, setSupport] = useState<Bill | null>(null);
  const openSupport = () => void loadBill().then(setSupport);
  useEffect(() => {
    if (!onPhone()) void loadBill().then((b) => billDue(b) && setSupport(b));
  }, []);
  const closeSupport = () => (billShown(), setSupport(null));
  const voiceSetupSeen = useRef(-1); // -1: not polled yet
  // Vision mode: the webcam fills the screen and each question carries one frame.
  const [vision, setVision] = useState(false);
  // Pilot mode: Ultron drives the PC; the server owns it, so this only mirrors and switches it.
  const [pilot, setPilot] = useState('');
  // On a phone, Pilot works in other apps (lib/pilot.ts). It asks for support at every switch-on.
  const [flying, setFlying] = useState(false);
  const flyingRef = useRef(flying);
  flyingRef.current = flying;
  const [pilotCard, setPilotCard] = useState<PilotCard | null>(null); // the tip banner at every tap on Pilot, with Pilot's own button under it
  useEffect(() => (pilotCard === 'off' ? whenPilotReady(() => setPilotCard('ready')) : undefined), [pilotCard]);
  const tapPilot = () => (flyingRef.current ? setFlying(false) : void pilotState().then(setPilotCard));
  const togglePilot = () =>
    fetch(`${hub()}/v1/ultron/pilot?on=${!pilot}`, { method: 'POST', headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        setPilot(d.on ? 'ready' : '');
        void announce(d.say);
      })
      .catch(() => undefined);
  // Phone: which camera(s) are on, and which bottom sheet is open.
  const [cam, setCam] = useState<Cam>('back');
  const camRef = useRef(cam);
  camRef.current = cam;
  const [scan, setScan] = useState(false); // reading the PC's link code
  const [sheet, setSheet] = useState<Sheet | null>(null);
  // Phone: something covers the whole screen, so the orb or humanoid behind it stops drawing (GPU, battery).
  const covered = onPhone() && (vision || scan || showSettings || !!setup);
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const visionRef = useRef(false);
  visionRef.current = vision;
  const [visionFloat, setVisionFloat] = useState<'none' | 'pip' | 'page' | 'app'>('none');
  const visionMini = useRef<(() => void) | null>(null);
  useEffect(() => {
    // the desktop app floats its window small and on top while vision is minimized
    if (IN_APP)
      void fetch(`${hub()}/v1/ultron/vision?on=${vision}&mini=${vision && visionFloat === 'app'}`, {
        method: 'POST',
        headers: authHeaders(),
      }).catch(() => undefined);
  }, [vision, visionFloat]);
  const visionSeen = useRef(-1);
  const pollRef = useRef<(() => void) | null>(null);
  tourRef.current = tour;
  const closeTour = useCallback(() => {
    localStorage.setItem('ultron.toured', '1');
    setTour(null);
  }, []);
  type Action = { ts: number; channel: string; tool: string; args: string; result: string };
  const [actions, setActions] = useState<Action[] | null>(null);
  const openActions = useCallback(() => {
    setActions([]);
    fetch(hub() + '/v1/ultron/actions?limit=150', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : { actions: [] }))
      .then((d) => setActions(d.actions))
      .catch(() => setActions([]));
  }, []);
  type SavedLesson = { id: string; ts: number; time: string; text: string; context?: string };
  const [savedLessons, setSavedLessons] = useState<SavedLesson[] | null>(null);
  const [lessonErr, setLessonErr] = useState('');
  const openLessons = useCallback(() => {
    setLessonErr('');
    setSavedLessons([]);
    fetch(hub() + '/v1/pencil/lessons', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : { lessons: [] }))
      .then((d) => setSavedLessons(Array.isArray(d.lessons) ? d.lessons : []))
      .catch(() => setSavedLessons([]));
  }, []);
  const deleteLesson = useCallback(async (id: string) => {
    setLessonErr('');
    try {
      const r = await fetch(`${hub()}/v1/pencil/lessons/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        setLessonErr(String(d.detail ?? r.status));
        return;
      }
      setSavedLessons((cur) => (cur ? cur.filter((x) => x.id !== id) : cur));
    } catch (e) {
      setLessonErr((e as Error).message);
    }
  }, []);
  const clearAllLessons = useCallback(async () => {
    setLessonErr('');
    try {
      const r = await fetch(`${hub()}/v1/pencil/lessons`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        setLessonErr(String(d.detail ?? r.status));
        return;
      }
      setSavedLessons([]);
    } catch (e) {
      setLessonErr((e as Error).message);
    }
  }, []);

  const [phase, setPhase] = useState<Phase>('idle');
  useEffect(() => {
    if (!flying || phase !== 'idle') return;
    const quiet = setTimeout(() => setFlying(false), 5 * 60_000);
    return () => clearTimeout(quiet);
  }, [flying, phase]);
  const [log, setLog] = useState<Line[]>([]);
  const [errorReport, setErrorReport] = useState<ErrorReportInput | null>(null);
  // Phone app: 'synced' = the PC answers (its brain, voice, history); else 'standalone'.
  const [link, setLinkState] = useState<'pc' | 'synced' | 'standalone'>(onPhone() ? 'standalone' : 'pc');
  const [phoneLink, setPhoneLink] = useState<PhoneLink>(loadLink);
  const [pairing, setPairing] = useState<{ key: string; address: string | null; port: number; link: { state: 'ready' | 'allow' | 'taken' | 'manual'; url?: string } } | null>(null);
  // Sponsorware: a supporter key opens new features a few weeks before everyone gets them.
  const [supporter, setSupporter] = useSupporter();
  const [supKey, setSupKey] = useState('');
  const [supError, setSupError] = useState('');
  const addKey = async (key: string): Promise<boolean> => {
    const lic = await checkKey(key);
    if (!lic) return (setSupError('That key is not valid, or it has run out.'), false);
    saveKey(key);
    setSupporter(lic);
    setSupKey('');
    return true;
  };
  const relink = useCallback(async () => {
    const ok = await checkLink();
    if (onPhone()) setLinkState(ok ? 'synced' : 'standalone');
    // Shared chat: show where you left off (on the PC or the phone), and remember it.
    const past = await fetchHistory();
    setLog((l) => (l.length ? l : past.map((e) => ({ role: e.role, text: e.text, meta: e.from === 'phone' ? 'phone' : undefined }))));
    const fresh = Number(localStorage.getItem(FRESH_KEY) || 0); // "new conversation"
    if (!historyRef.current.length)
      historyRef.current = past.filter((e) => e.ts > fresh).slice(-10).map((e) => ({ role: e.role === 'ultron' ? 'assistant' : 'user', content: e.text }));
    return ok;
  }, []);
  useEffect(() => {
    let dead = false;
    void hydrateVault().then(() => {
      if (dead) return;
      const hydrated = loadLink();
      setPhoneLink(hydrated);
      setSetup((s) => (s === 'start' && (hydrated.address || cloudNames(hydrated).length) ? null : s));
      void relink();
    });
    if (!onPhone())
      return () => {
        dead = true;
      };
    const check = () => void checkLink().then((ok) => setLinkState(ok ? 'synced' : 'standalone'));
    const id = setInterval(check, 15000);
    // Web app: timers stand still while the phone is locked, and an iPhone takes the microphone away.
    const back = () => {
      if (document.hidden || !onWebPhone()) return;
      check();
      void ctxRef.current?.resume().catch(() => undefined);
      if (streamRef.current?.getTracks().every((t) => t.readyState === 'ended')) stopMicRef.current();
    };
    document.addEventListener('visibilitychange', back);
    return () => {
      dead = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', back);
    };
  }, [relink]);
  const [draft, setDraft] = useState('');
  // Tool menu in the chat bar: opened by its button, or by typing "/" followed by a filter.
  const [tools, setTools] = useState<{ name: string; description: string; group: string; on: boolean }[]>([]);
  const [toolMenu, setToolMenu] = useState(false);
  const toolsOpen = toolMenu || draft.startsWith('/');
  const toolFilter = draft.startsWith('/') ? draft.slice(1).trim().toLowerCase() : '';
  const shownTools = tools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(toolFilter));
  const loadTools = useCallback(() => {
    fetch(hub() + '/v1/ultron/tools', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : []))
      .then((all: { name: string; description: string; group: string; on: boolean }[]) =>
        setTools(all.map((t) => ({ ...t, group: t.group.replace(/_tools$|_control$/, '').replace(/_/g, ' ') }))),
      )
      .catch(() => setTools([]));
  }, []);
  useEffect(() => {
    if (toolsOpen) loadTools();
  }, [toolsOpen, loadTools]);
  // The box shows what the server has: a refused or failed switch is read back.
  const switchTool = (name: string, on: boolean) => {
    setTools((all) => all.map((t) => (t.name === name ? { ...t, on } : t)));
    fetch(hub() + '/v1/ultron/tools', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name, on }),
    })
      .then((r) => {
        if (!r.ok) loadTools();
      })
      .catch(loadTools);
  };
  const pickTool = (name: string) => {
    setDraft(`${name.replace(/_/g, ' ')}: `);
    setToolMenu(false);
    document.getElementById('jv-input')?.focus();
  };
  // Owner lock: when on, only this window can change or restart Ultron.
  const [locked, setLocked] = useState(() => !!localStorage.getItem('ultron.owner'));
  // Kept on the PC, so it also applies to the desktop voice and Telegram. null: no PC to ask.
  const [adhd, setAdhd] = useState<boolean | null>(null);
  useEffect(() => {
    if (!showSettings) return;
    fetch(hub() + '/v1/ultron/accessibility', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setAdhd(d ? !!d.adhd : null))
      .catch(() => setAdhd(null));
  }, [showSettings]);
  const toggleAdhd = (on: boolean) => {
    setAdhd(on);
    fetch(hub() + '/v1/ultron/accessibility', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ adhd: on }),
    })
      .then((r) => r.ok || setAdhd(!on))
      .catch(() => setAdhd(!on));
  };
  const toggleOwner = useCallback((on: boolean) => {
    if (on) {
      void fetch(hub() + '/v1/ultron/owner', { method: 'POST', headers: authHeaders() })
        .then((r) => r.json())
        .then((d) => {
          if (d.key) localStorage.setItem('ultron.owner', d.key);
          setLocked(true);
        })
        .catch(() => undefined);
    } else {
      void fetch(hub() + '/v1/ultron/owner', { method: 'DELETE', headers: authHeaders() })
        .then(() => {
          localStorage.removeItem('ultron.owner');
          setLocked(false);
        })
        .catch(() => undefined);
    }
  }, []);
  type Finding = { severity: string; title: string; target: string; detail: string };
  type Bounty = { active: string | null; recent?: boolean; in_scope?: string[]; counts?: Record<string, number>; findings?: Finding[] };
  const [bounty, setBounty] = useState<Bounty>({ active: null });

  // Active bug-bounty session + findings, refreshed often (they grow during recon).
  useEffect(() => {
    const load = () =>
      fetch(hub() + '/v1/ultron/bugbounty', { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setBounty(d))
        .catch(() => undefined);
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, []);

  // Live machine + brain stats for the System card; CPU history drives its sparkline.
  type Stats = {
    cpu: number; ram_used: number; ram_total: number; model: string; reply_ms: number; uptime_s: number;
    gpu?: { name: string; util: number; vram_used: number; vram_total: number };
    test?: { state: string; done: number; total: number; section: string; at: number; end?: number; took?: number;
      checks?: { name: string; ok: boolean; section: string }[] } | null;
    activity?: string;
    actions?: { ts: number; tool: string; args: string; result: string }[];
    health?: { score: number; at: number; items: { name: string; score: number; detail: string }[] } | null;
  };
  // Which brain answers (local, cloud or hybrid) and that each dependency is up. Who answers
  // depends on the first part — "local" is this PC, though a vision question still posts its
  // frame to the cloud when a vision key is set — so the mode is worth a permanent chip
  // rather than a log line; the rest is what turns "Ultron isn't working" into the one thing
  // that has to be started, pulled or re-keyed.
  type BrainMode = { mode: 'local' | 'cloud' | 'hybrid' | 'none'; provider: string | null; local_model: string | null };
  type Health = BrainMode & {
    ok: boolean;
    omniroute: { status: string; models: number; text: string };
    ollama: { status: string; models: number; text: string };
    mic: { status: string; detail?: string };
  };
  const [brain, setBrain] = useState<Health | null>(null);
  useEffect(() => {
    const load = () =>
      fetch(hub() + '/v1/ultron/health', { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: Health | null) => d && setBrain(d))
        .catch(() => undefined);
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, []);
  const [stats, setStats] = useState<Stats | null>(null);
  const [cpuHist, setCpuHist] = useState<number[]>([]);
  // A gateway error means the server is gone, so the next poll waits longer and the HUD
  // says so once. Self-rescheduling instead of setInterval, because the interval itself is
  // what has to grow: hammering a dead port every 2.5 s is what made the console unreadable.
  const [dead, setDead] = useState<Refusal | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let run: Refusal | null = null;
    const load = async () => {
      let status = 0;
      try {
        const r = await fetch(hub() + '/v1/ultron/stats', { headers: authHeaders() });
        status = r.status;
        const d: Stats | null = r.ok ? await r.json() : null;
        if (alive && d) {
          setStats(d);
          setCpuHist((h) => [...h, d.cpu].slice(-40));
        }
      } catch {
        status = 0; // no socket at all: the built HUD shares the server's origin
      }
      if (!alive) return;
      run = afterReply(run, status);
      setDead(run);
      timer = window.setTimeout(load, 2500 + backoff(run));
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  const [now, setNow] = useState(() => new Date());
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const phaseRef = useRef<Phase>('idle');
  const levelRef = useRef(0);
  // What the orb reacts to beyond the phase: effort and tools from the brain's
  // status frames, and one-off beats (performance.now() times).
  const orbRef = useRef({ effort: 'easy' as Effort, tools: 0, wakeAt: -Infinity, doneAt: -Infinity, errorAt: -Infinity });
  const orbBeat = useCallback((beat: 'wakeAt' | 'doneAt' | 'errorAt') => {
    orbRef.current[beat] = performance.now();
  }, []);

  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const phoneEarsRef = useRef(false); // Android: mic on (the phone's own recognizer)
  const resumeRef = useRef<() => void>(() => {});
  const stopMicRef = useRef<() => void>(() => {});
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const pcmRef = useRef<Ring | null>(null); // the last seconds of mic audio
  const outAnalyserRef = useRef<AnalyserNode | null>(null);
  const earsOnRef = useRef(false); // the local ears are waiting for a sentence
  const draftRef = useRef<Draft | null>(null); // the sentence so far, written down during the pause
  const draftsRef = useRef(oneAtATime()); // a dropped draft still runs to its end on the server
  const vadRef = useRef({ floor: 0.01, aboveSince: 0, belowSince: 0, speech: false, speechStart: 0, speechFrom: 0 });

  const abortRef = useRef<AbortController | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const historyRef = useRef<Array<{ role: string; content: string }>>([]);
  const replyRef = useRef(''); // the reply so far, kept if a new question cuts it off
  const runIdRef = useRef(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recogRef = useRef<any>(null);
  const heardRef = useRef<(said: string) => void>(() => {});
  const awakeRef = useRef(0); // follow-ups skip the wake word until this time
  const spokenRef = useRef(''); // reply currently being spoken (echo filter)
  const spokeAtRef = useRef(0); // when Ultron last finished speaking
  const saidRef = useRef<{ at: number; text: string }[]>([]); // everything said in the last 20 s
  /** Ultron just finished (or was cut off): remember the words, like the desktop app does. */
  const markSpoke = () => {
    spokeAtRef.current = Date.now();
    saidRef.current = [...saidRef.current.filter((x) => Date.now() - x.at < 20000), { at: Date.now(), text: spokenRef.current }];
  };
  const netErrRef = useRef(0); // consecutive "network" errors from the recognizer
  const bargeRef = useRef<() => void>(() => {}); // stop speaking + listen (set below)
  const [awakeUntil, setAwakeUntil] = useState(0);
  const [blockedUntil, setBlockedUntil] = useState(0);
  const blockedSeenRef = useRef(-1);
  const [heardLive, setHeardLive] = useState('');
  const [approvals, setApprovals] = useState<Array<{
    id: string;
    tool: string;
    args: Record<string, unknown>;
    primary_reason: string;
    rule_ids: string[];
    decision: string;
    kind?: string;
    goal?: string;
    target_app?: string;
    planned_steps?: string[];
    max_clicks?: number;
  }>>([]);
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [pilotClicks, setPilotClicks] = useState<{ used: number; max: number }>({ used: 0, max: 5 });

  const stopPilot = useCallback(async () => {
    try {
      await fetch(`${hub()}/v1/pencil/pilot/stop`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
      setLog((l) => [...l, { role: 'system', text: 'Pilot stopped.' }]);
    } catch (e) {
      setLog((l) => [...l, { role: 'system', text: `Stop Pilot error: ${(e as Error).message}` }]);
    } finally {
      pollRef.current?.();
    }
  }, []);

  const decideApproval = useCallback(async (id: string, allow: boolean) => {
    setApprovalBusy(id);
    try {
      const r = await fetch(`${hub()}/v1/pencil/firewall/${allow ? 'approve' : 'deny'}`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ id }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        const msg = allow
          ? `Approved: ${String(d.result ?? 'Done.')}`
          : 'Denied — action was not executed.';
        setLog((l) => [...l, { role: 'system', text: msg }]);
      } else {
        setLog((l) => [...l, { role: 'system', text: `Approval refused: ${String(d.detail ?? r.status)}` }]);
      }
      setApprovals((cur) => cur.filter((a) => a.id !== id));
    } catch (e) {
      setLog((l) => [...l, { role: 'system', text: `Approval error: ${(e as Error).message}` }]);
    } finally {
      setApprovalBusy(null);
      pollRef.current?.();
    }
  }, []);

  const update = (patch: Partial<Settings>) =>
    setSettings((s) => {
      const next = { ...s, ...patch };
      try {
        localStorage.setItem('ultron.settings', JSON.stringify(next));
      } catch {
        /* private mode: settings just don't persist */
      }
      return next;
    });

  // Ultron's look (orb or humanoid) is saved on the server, so a voice command, this panel and the
  // Settings page agree. It is kept apart from the orb settings: switching must not restart the mic loop.
  const [look, setLookState] = useState<Look>(onPhone() ? settings.look : 'orb');
  // Phone: the humanoid takes a while to load, so the orb stays until it can be seen, and it stays
  // loaded behind the orb after that. The camera view has no look of its own.
  const [headReady, setHeadReady] = useState(false);
  const [orbRun, setOrbRun] = useState(0); // counts new starts after the graphics were lost
  const headKept = useRef(false);
  headKept.current = look === 'humanoid' || (onPhone() && headKept.current);
  const shown = onPhone() ? shownLook(look, headReady, vision) : look;
  const lookRef = useRef<Look>('orb');
  lookRef.current = shown;
  const setLook = (v: Look) => {
    setLookState(v);
    if (onPhone()) return; // the phone's look is its own
    fetch(`${hub()}/v1/ultron/sentinel?on=${v === 'humanoid'}`, { method: 'POST', headers: authHeaders() }).catch(() => undefined);
  };

  // The humanoid follows this window's voice, or the desktop app's wake-word voice when this window is idle.
  // It runs from the other local host name, so the browser gives it its own process: its heavy start-up
  // and rendering never stall this window.
  const humanoidRef = useRef<HTMLIFrameElement>(null);
  // Phone: same origin is fine (the sandbox already gives the frame an opaque origin).
  const humanoidOrigin = onPhone() ? '' : `${location.protocol}//${location.hostname === 'localhost' ? '127.0.0.1' : 'localhost'}:${location.port}`;
  useEffect(() => {
    const seen = (e: MessageEvent) => {
      if (typeof e.data?.ready === 'boolean' && e.source && e.source === humanoidRef.current?.contentWindow) setHeadReady(e.data.ready);
    };
    window.addEventListener('message', seen);
    return () => window.removeEventListener('message', seen);
  }, []);
  useEffect(() => {
    if (look !== 'humanoid') return;
    const DESKTOP: Record<string, string> = { hearing: 'listening', follow: 'listening', thinking: 'thinking', speaking: 'speaking' };
    let desktop = 'idle';
    let sent = '';
    const push = (force = false) => {
      const p = phaseRef.current;
      const state = p !== 'idle' ? p : desktop;
      if (state !== sent || force) {
        sent = state;
        humanoidRef.current?.contentWindow?.postMessage({ state }, '*'); // sandboxed: no origin to name; it only carries a state
      }
    };
    const fast = setInterval(push, 150);
    const slow = setInterval(() => {
      fetch(hub() + '/v1/ultron/presence', { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { desktop = DESKTOP[d?.state] ?? 'idle'; push(true); })
        .catch(() => undefined);
    }, 700);
    return () => { clearInterval(fast); clearInterval(slow); };
  }, [look, humanoidOrigin]);
  // Which side panels are folded away, remembered between visits.
  const [folded, setFolded] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('ultron.folded') || '{}'); } catch { return {}; }
  });
  const fold = (k: string) => setFolded((f) => {
    const next = { ...f, [k]: !f[k] };
    try { localStorage.setItem('ultron.folded', JSON.stringify(next)); } catch { /* not saved */ }
    return next;
  });

  const go = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const say = useCallback((line: Line) => setLog((l) => [...l.slice(-60), line]), []);

  // ---------------------------------------------------------------- recording
  /** The local ears (Whisper): the loop below watches the mic level for a sentence. */
  const startEars = useCallback(() => {
    if (!streamRef.current) return;
    earsOnRef.current = true;
    draftRef.current = null;
    Object.assign(vadRef.current, { speech: false, aboveSince: 0, belowSince: 0 });
  }, []);

  /** Both kinds of ears off. */
  const stopEars = useCallback(() => {
    recogRef.current?.abort();
    recogRef.current = null;
    earsOnRef.current = false;
    draftRef.current = null;
  }, []);

  /** Write down what was said since the sentence began, and check whose voice it is. */
  const transcribe = useCallback((): Draft | null => {
    const ring = pcmRef.current;
    if (!ring) return null;
    const { speechFrom } = vadRef.current;
    const clip = ringSlice(ring, speechFrom);
    const lang = sttLanguage(settingsRef.current.lang, onlyEnglish());
    const draft: Draft = {
      finished: false,
      // Only the owner's voice gets answered here too (a no-op until a voice is learned).
      heard: Promise.all([
        draftsRef.current.run(() => transcribeAudio(toWav16k(clip, ring.rate), 'utterance.wav', lang)),
        isOwnerVoice(ring, speechFrom, ring.pos),
      ]).then(([{ text }, owner]) => {
        draft.finished = soundsFinished(text || '');
        return { said: (text || '').trim(), owner };
      }),
    };
    draft.heard.catch(() => undefined); // reported by finishUtterance, if it is used at all
    return draft;
  }, []);

  /**
   * True when *heard* is most likely Ultron's own voice coming back through
   * the mic: it overlaps the reply being spoken (or just spoken).
   * ponytail: word-overlap heuristic; headphones avoid echo entirely.
   */
  const isEcho = useCallback((heard: string): boolean => {
    const recent = phaseRef.current === 'speaking' || phaseRef.current === 'thinking' || Date.now() - spokeAtRef.current < 1500;
    if (!recent) {
      // Later on, only a clear repeat of what Ultron said in the last 20 s is echo.
      return isPastEcho(heard, saidRef.current.filter((x) => Date.now() - x.at < 20000).map((x) => x.text));
    }
    // After Ultron stops, a short answer like "send"/"cancel" is the user,
    // even though the draft read-back contains those words.
    if (phaseRef.current === 'listening' && /^\s*(send|yes|yeah|ok|cancel|no|nope|haan|nahi|stop)\b/i.test(heard)) return false;
    const reply: string[] = spokenRef.current.toLowerCase().match(/[a-z0-9']+/g) ?? [];
    const all: string[] = heard.toLowerCase().match(/[a-z0-9']+/g) ?? [];
    // Ignore little words ("the", "to", "it") that match any reply.
    const words = all.filter((w) => w.length > 3);
    if (!words.length) return all.length > 0 && all.every((w) => reply.includes(w));
    if (!reply.length) return false;
    // Loose match: recognizers mishear our own voice ("Draft saved" -> "Draft
    // safe"), so a word counts if a reply word shares its first 4 letters.
    const inReply = (w: string) => reply.some((r) => r === w || (w.length >= 4 && r.startsWith(w.slice(0, 4))));
    return words.filter(inReply).length / words.length >= 0.5;
  }, []);

  /**
   * Cut Ultron's own words out of what was heard, keeping the user's. isEcho
   * judges the whole utterance, so when you talk over the tail of a reply the
   * mix ("…I said bug bounty. Could you please repeat the request…") slips
   * through. Any run of 3+ words that also runs in the reply is echo.
   */
  const stripEcho = useCallback((heard: string): string => {
    const recent = phaseRef.current === 'speaking' || phaseRef.current === 'thinking' || Date.now() - spokeAtRef.current < 4000;
    if (!recent) return heard;
    const norm = (w: string) => w.toLowerCase().replace(/[^a-z0-9']/g, '');
    const reply = (spokenRef.current.match(/\S+/g) ?? []).map(norm).filter(Boolean);
    const toks = heard.match(/\S+/g) ?? [];
    const words = toks.map(norm);
    const same = (a: string, b: string) => a === b || (a.length >= 4 && b.startsWith(a.slice(0, 4)));
    const cut = new Array(toks.length).fill(false);
    for (let i = 0; i < toks.length; i++) {
      for (let j = 0; j < reply.length; j++) {
        let k = 0;
        while (i + k < toks.length && j + k < reply.length && same(words[i + k], reply[j + k])) k++;
        if (k >= 3) for (let n = i; n < i + k; n++) cut[n] = true;
      }
    }
    return toks.filter((_, n) => !cut[n]).join(' ');
  }, []);

  /**
   * Always-on browser speech recognition (Edge: Azure, Chrome: Google): one
   * continuous session for as long as the mic is on, also while Ultron talks.
   * Words accumulate until you pause for `pauseMs`, so a short breath mid-
   * sentence doesn't cut you off. Returns false when unsupported (→ Whisper).
   */
  const startRecognition = useCallback((): boolean => {
    if (recogRef.current) return true; // already listening
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) return false;
    const r = new SR();
    r.lang = settingsRef.current.lang;
    r.interimResults = true;
    r.continuous = true;
    let final = '';
    let interim = '';
    let failed = false;
    let retryMs = 0;
    let timer: number | undefined;
    let uttFrom = -1; // where this sentence starts in the mic ring buffer
    const commit = () => {
      timer = undefined;
      const said = stripEcho(`${final} ${interim}`.replace(/\s+/g, ' ').trim());
      final = '';
      interim = '';
      setHeardLive('');
      const ring = pcmRef.current;
      const from = uttFrom;
      uttFrom = -1;
      if (!said || isEcho(said)) return;
      // Short phrases ("yes", "send", "Ultron") are checked too; only stop words
      // skip the check (stopping is harmless). Clips the server can't judge
      // (voice_id.MIN_SECONDS) pass there, except while a yes is pending.
      if (STOP_WORDS.test(said)) return heardRef.current(said);
      // Only the owner's voice gets answered (a no-op until a voice is learned).
      // No mic audio for this sentence still asks the server (#81).
      const check =
        ring && from >= 0
          ? isOwnerVoice(ring, from, ring.pos - ring.rate * (settingsRef.current.pauseMs / 1000 - 0.3))
          : checkNoAudio();
      void check.then((v) =>
        v.owner ? heardRef.current(said) : setLog((l) => [...l, { role: 'system', text: ignoredNote(said, v) }]),
      );
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onresult = (e: any) => {
      const ring = pcmRef.current;
      // results arrive ~1 s after you start talking: start the clip that much earlier
      if (uttFrom < 0 && ring) uttFrom = Math.max(0, ring.pos - ring.rate);
      interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += ` ${t}`;
        else interim += t;
      }
      const live = `${final} ${interim}`.replace(/\s+/g, ' ').trim();
      if (isEcho(live)) {
        final = '';
        interim = '';
        uttFrom = -1;
        return;
      }
      netErrRef.current = 0;
      setHeardLive(live);
      // Barge-in: stop words cut it off while thinking or speaking; talking
      // over it only counts while it is actually speaking. During "thinking"
      // a late result of the user's own question must not abort the reply.
      const p = phaseRef.current;
      if (shouldBargeIn(p, live, spokenRef.current, settingsRef.current.bargeIn)) bargeRef.current();
      window.clearTimeout(timer);
      timer = window.setTimeout(commit, settingsRef.current.pauseMs);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onerror = (e: any) => {
      console.warn('[ultron] speech recognition error:', e.error, e.message);
      if (!['no-speech', 'aborted'].includes(e.error)) {
        setLog((l) => [...l, { role: 'system', text: `Speech recognition: ${e.error}${e.message ? ` (${e.message})` : ''}` }]);
      }
      if (e.error === 'network' && ++netErrRef.current < 3) {
        retryMs = 1000; // internet blip: retry the browser recognizer first
        return;
      }
      if (['not-allowed', 'service-not-allowed', 'network', 'language-not-supported'].includes(e.error)) {
        failed = true;
        setLog((l) => [...l, { role: 'system', text: `Browser speech recognition unavailable (${e.error}); using local Whisper.` }]);
        setSettings((s) => ({ ...s, ears: 'whisper' }));
        settingsRef.current = { ...settingsRef.current, ears: 'whisper' };
      }
    };
    r.onend = () => {
      if (recogRef.current === r) recogRef.current = null;
      if (!streamRef.current) {
        window.clearTimeout(timer);
        setHeardLive('');
        return;
      }
      if (failed) {
        if (phaseRef.current === 'listening') startEars();
        return;
      }
      // Browsers end even "continuous" sessions now and then: restart right
      // away. Words already heard stay pending; the pause timer still fires.
      window.setTimeout(() => startRecognitionRef.current(), retryMs);
      retryMs = 0;
    };
    r.onstart = () => console.info('[ultron] speech recognition listening', r.lang);
    try {
      r.start();
    } catch (e) {
      console.warn('[ultron] speech recognition failed to start:', e);
      return false;
    }
    recogRef.current = r;
    return true;
  }, [isEcho, stripEcho, startEars]);
  const startRecognitionRef = useRef(startRecognition);
  startRecognitionRef.current = startRecognition;

  /** Back to listening if the mic is live, else standby. */
  const resume = useCallback(() => {
    if (onNativePhone()) {
      // Android: the phone's recognizer, one sentence at a time, while the mic is on.
      if (!phoneEarsRef.current) return go('idle');
      go('listening');
      void listenOnce(settingsRef.current.lang).then(
        (said) => {
          if (!phoneEarsRef.current || phaseRef.current !== 'listening') return;
          if (!said) return resumeRef.current();
          // The phone's recognizer gives no audio to check: refused while a yes is pending (#81).
          void checkNoAudio().then((v) => {
            if (v.owner) return heardRef.current(said);
            setLog((l) => [...l, { role: 'system', text: ignoredNote(said, v) }]);
            resumeRef.current();
          });
        },
        (e) => {
          phoneEarsRef.current = false;
          go('idle');
          setLog((l) => [...l, { role: 'system', text: `Microphone: ${(e as Error)?.message ?? e}` }]);
        },
      );
      return;
    }
    if (!streamRef.current) return go('idle');
    go('listening');
    // A phone's browser can't recognize speech while this page also holds the microphone
    // (and an iPhone's home screen has no recognition at all): the PC writes it down.
    if (settingsRef.current.ears === 'whisper' || onWebPhone() || !startRecognition()) startEars();
  }, [go, startRecognition, startEars]);
  resumeRef.current = resume;

  // ----------------------------------------------------------------- speaking
  const playKokoro = useCallback(async (blob: Blob, runId: number) => {
    const ctx = ctxRef.current ?? new AudioContext();
    ctxRef.current = ctx;
    if (!outAnalyserRef.current) {
      const out = ctx.createAnalyser();
      out.fftSize = 1024;
      out.connect(ctx.destination);
      outAnalyserRef.current = out;
    }
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    if (runId !== runIdRef.current) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(outAnalyserRef.current!);
    sourceRef.current = src;
    await playOut(ctx, src);
    if (sourceRef.current === src) sourceRef.current = null;
  }, []);

  const playBrowser = useCallback(
    (text: string, runId: number) =>
      new Promise<void>((resolve) => {
        if (runId !== runIdRef.current) return resolve();
        const s = settingsRef.current;
        // Hindi needs a Hindi voice: an English one mangles it
        const hindi = isHindi(text);
        // Android's WebView has no speechSynthesis: the phone's own voice instead.
        if (onNativePhone()) return void speakNative(text, hindi ? 'hi-IN' : s.lang, isMaleVoice(s.kokoroVoice), s.rate).catch(() => undefined).then(resolve);
        if (!HAS_BROWSER_VOICE) return resolve(); // the reply is still on screen
        const u = new SpeechSynthesisUtterance(text);
        const v = hindi ? speechSynthesis.getVoices().find((x) => x.lang === 'hi-IN') : pickBrowserVoice(s.browserVoice);
        if (v) u.voice = v;
        if (hindi) u.lang = 'hi-IN';
        u.rate = s.rate;
        u.onend = u.onerror = () => resolve();
        if (onWebPhone()) {
          // An iPhone can refuse to speak outside a tap without saying so: move on, the text is on screen.
          const stop = giveUp(() => started, () => (speechSynthesis.cancel(), resolve()), 5);
          let started = false;
          u.onstart = () => void (started = true);
          u.onend = u.onerror = () => (stop(), resolve());
        }
        speechSynthesis.speak(u);
      }),
    [],
  );

  const interrupt = useCallback(() => {
    runIdRef.current++;
    orbRef.current.tools = 0;
    orbRef.current.effort = 'easy';
    markSpoke(); // keep filtering echo of the cut-off reply
    abortRef.current?.abort();
    abortRef.current = null;
    // Drop the empty "thinking" reply line if it never got any text (e.g. stopped
    // while thinking): otherwise its "···" placeholder stays in the transcript.
    setLog((l) =>
      l.length && l[l.length - 1].role === 'ultron' && !l[l.length - 1].text ? l.slice(0, -1) : l,
    );
    if (onNativePhone()) stopNative();
    else if (HAS_BROWSER_VOICE) speechSynthesis.cancel();
    try {
      sourceRef.current?.stop();
    } catch {
      /* already stopped */
    }
    sourceRef.current = null;
  }, []);

  // ------------------------------------------------------------- conversation
  const respond = useCallback(
    async (text: string, spoken = false) => {
      const runId = ++runIdRef.current;
      const abort = new AbortController();
      abortRef.current = abort;
      const s = settingsRef.current;
      orbRef.current.effort = 'easy';
      orbRef.current.tools = 0;
      // A new question retires the last error: whatever it was about is over, and a
      // panel that outlives its failure reads as a current one (the X still works).
      setErrorReport(null);
      go('thinking');
      say({ role: 'user', text });
      if (LEARN_VOICE.test(text)) setTour(VOICE);

      const view = onPhone() ? cameraCommand(text, camRef.current) : null;
      if (view) {
        setVision(view !== 'off');
        if (view !== 'on' && view !== 'off') setCam(view);
        abortRef.current = null;
        return resume();
      }
      if (onNativePhone() && /^\W*(start |open |turn on )?pilot( mode)?( on)?\W*$/i.test(text)) {
        if (!flyingRef.current) tapPilot();
        abortRef.current = null;
        return go('idle');
      }
      // A task you taught comes first: its name may read like a command ("open YouTube and…").
      const known = onNativePhone() ? await lessons() : [];
      const task = onNativePhone() ? parseTask(text, known.map((l) => l.name)) : null;
      if (task && (task.do === 'learn' || task.do === 'replay')) {
        const state = await pilotState();
        if (state !== 'ready') {
          setPilotCard(state);
          abortRef.current = null;
          return go('idle');
        }
      }
      const newLook = onNativePhone() && !task ? lookCommand(text) : null;
      if (newLook) setLook(newLook);
      const routine = onNativePhone() && !task && !newLook ? await routineCommand(text, () => runId === runIdRef.current) : null;
      const command = onNativePhone() && !task && !newLook && !routine ? parseCommand(text, isSynced()) : null;
      const did =
        (task && (await runTask(task, known, abort.signal))) ||
        (newLook && LOOK_SAID[newLook]) ||
        routine ||
        (onNativePhone() && !isSynced() && memoryCommand(text)) ||
        (command && (await runCommand(command)));
      if (runId !== runIdRef.current) return;
      if (did) {
        say({ role: 'ultron', text: did });
        go('speaking');
        await playBrowser(did, runId);
        if (runId !== runIdRef.current) return;
        abortRef.current = null;
        return resume();
      }
      if (onPhone() && flyingRef.current) {
        const said = await fly(text, loadLink(), abort.signal);
        if (runId !== runIdRef.current) return;
        say({ role: 'ultron', text: said });
        go('speaking');
        await playBrowser(said, runId);
        if (runId !== runIdRef.current) return;
        abortRef.current = null;
        return resume();
      }
      if (onWebPhone() && !isSynced() && !(await relink())) {
        say({ role: 'system', text: loadLink().key ? 'Your PC isn’t answering. Check that it is on, Ultron is running, and Tailscale is connected on both.' : 'Link your PC first: Settings, Your PC.' });
        abortRef.current = null;
        return resume();
      }
      if (NEW_CHAT.test(text)) {
        historyRef.current = [];
        replyRef.current = '';
        localStorage.setItem(FRESH_KEY, String(Date.now() / 1000));
        say({ role: 'ultron', text: 'Fresh start.' });
        abortRef.current = null;
        return resume();
      }
      // The last reply was cut off by this question: keep what it said, so the model
      // knows that turn happened (otherwise it redoes old requests).
      const h = historyRef.current;
      if (h.length && h[h.length - 1].role === 'user')
        h.push({ role: 'assistant', content: `${replyRef.current.trimEnd()}…` });
      replyRef.current = '';
      historyRef.current.push({ role: 'user', content: text });
      // A worked example pins the persona harder than the system prompt alone:
      // Nemotron otherwise falls back to "I'm a model trained by NVIDIA".
      const persona = [
        { role: 'user', content: 'Who are you, and are you Nemotron or made by NVIDIA?' },
        { role: 'assistant', content: `I am Pencil, ${s.callMe || 'sir'}, an Artificial Intelligence created by your creator.` },
      ];
      // Away from the PC the phone looks things up itself; linked, the PC's brain does.
      const looked = onNativePhone() && !isSynced() ? (visionRef.current ? '' : HANDS_NOTE) + memoryNote() + (await facts(text, abort.signal)) : '';
      if (runId !== runIdRef.current) return;
      const language = replyIn(text, s.lang);
      const messages = [{ role: 'system', content: systemPrompt(s) + looked + language }, ...persona, ...historyRef.current.slice(-HISTORY_LIMIT)];

      // Sentences are voiced as soon as they complete, in order, so speech
      // starts long before the whole reply has been generated.
      let playing: Promise<void> = Promise.resolve();
      // Phone away from the PC: no PC voice, so Android's own (playBrowser -> native).
      const engine = isSynced() ? s.engine : 'browser';
      const speak = (sentence: string) => {
        const clean = cleanForSpeech(sentence, s.creator);
        if (!/[a-z0-9\u0900-\u097f]/i.test(clean)) return; // Hindi-only sentences are speech too
        const audio =
          engine === 'kokoro'
            ? synthesizeSpeech(clean, { voiceId: s.kokoroVoice, speed: s.rate, signal: abort.signal }).catch(() => null)
            : engine === 'ultron'
              ? ultronSpeech(clean, abort.signal).catch(() => null)
              : null;
        playing = playing.then(async () => {
          if (runId !== runIdRef.current) return;
          const blob = await audio;
          if (runId !== runIdRef.current) return;
          if (phaseRef.current !== 'speaking') go('speaking');
          if (engine !== 'browser' && blob) await playKokoro(blob, runId);
          else await playBrowser(clean, runId);
        });
      };

      let image = (visionRef.current && visionFrame.grab()) || null; // what the camera sees now
      // A phone's camera takes a moment to start: wait for it rather than answer without looking.
      for (let i = 0; i < 50 && !image && onPhone() && visionRef.current; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (runId !== runIdRef.current) return;
        image = visionFrame.grab();
      }
      if (!image && onPhone() && visionRef.current) {
        // No permission, or another app holds the camera: say so, or the AI answers without a picture.
        const blind = onWebPhone() ? 'My camera shows me nothing. Allow the camera for this page, or close it and open it again.' : 'My camera shows me nothing. Allow the camera for Ultron in Android’s settings, or close it and open it again.';
        historyRef.current.pop(); // nobody answered this question
        say({ role: 'ultron', text: blind });
        go('speaking');
        await playBrowser(blind, runId);
        if (runId !== runIdRef.current) return;
        abortRef.current = null;
        return resume();
      }
      const body = { model: s.model, messages, temperature: 0.6, max_tokens: s.replyStyle === 'short' ? 300 : 900 };
      const routes: Array<[string, object, HeadersInit]> = !isSynced()
        ? [] // the phone's own brains answer below
        : onPhone()
          ? [[`${hub()}/v1/chat/completions`, { ...body, model: LOCAL_MODEL }, authHeaders()]] // /omni is the PC's dev proxy only
          : s.model === LOCAL_MODEL
          ? [['/v1/chat/completions', body, authHeaders()]]
          : [
              // reasoning_effort none: Nemotron otherwise "thinks" silently first
              // (~1.7s vs 0.6s to first word); every combo model accepts it.
              ['/omni/v1/chat/completions', { ...body, model: import.meta.env.VITE_ULTRON_CLOUD_MODEL || 'ultron-free', reasoning_effort: 'none' }, {}],
              // ponytail: local fallback only if the cloud fails before the first token.
              ['/v1/chat/completions', { ...body, model: LOCAL_MODEL }, authHeaders()],
            ];

      const alone = isSynced()
        ? []
        : phoneRoutes(loadLink(), pcKeys(), messages, image, (await gemmaState()).state === 'ready', { temperature: body.temperature, max_tokens: body.max_tokens });
      if (runId !== runIdRef.current) return;
      if (!isSynced() && !alone.length) {
        historyRef.current.pop();
        say({ role: 'system', text: 'I need a brain first: link your PC, add a free AI key, or use Gemma on this phone.' });
        setSetup('start');
        abortRef.current = null;
        return resume();
      }

      let full = '';
      let pending = '';
      say({ role: 'ultron', text: '' });
      // Show and voice text as it arrives, one finished sentence at a time.
      const feed = (delta: string) => {
        full += delta;
        pending += delta;
        if (onNativePhone() && recitesHands(full)) full = pending = HANDS_SAID; // before askedLook: the note names both looks
        const to = onNativePhone() ? askedLook(full) : null; // the AI understood a wish for another look
        if (to) {
          setLook(to);
          full = pending = LOOK_SAID[to];
        }
        const shown = cleanForSpeech(onPhone() ? full.replace(/\[[^\]]*$/, '') : full, s.creator);
        spokenRef.current = shown;
        replyRef.current = cleanForSpeech(full);
        setLog((l) => [...l.slice(0, -1), { role: 'ultron', text: shown }]);
        let m: RegExpMatchArray | null;
        while ((m = pending.match(/^([\s\S]*?[.!?…।])(\s+)/))) {
          speak(m[1]);
          pending = pending.slice(m[0].length);
        }
        const clause = pending.length === full.length ? firstClause(pending) : ''; // nothing said yet
        if (clause) {
          speak(clause);
          pending = pending.slice(clause.length);
        }
      };
      // The brain adds live data, Gmail, PC control, memory and reminders,
      // streamed so speech starts on the first sentence. If it fails before
      // answering, we fall back to plain streaming chat below.
      // emptyResponse: the brain finished without a word and without an error. That
      // means it heard Ultron's own voice and dropped it on purpose: no fallbacks.
      let emptyResponse = false;
      let brainReportedError = false;
      let lastError = '';
      if (s.model !== LOCAL_MODEL && isSynced()) {
        try {
          const r = await fetch(hub() + '/v1/ultron/reply/stream', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            // events: status frames (effort, tool use) for the orb, mixed into the text
            body: JSON.stringify({
              conversation_id: 'voice',
              spoken, // heard, not typed: answering a pending action needs a voice match
              messages,
              events: true,
              image: image || undefined,
            }),
            signal: abort.signal,
          });
          if (!r.ok || !r.body) throw new Error(`brain ${r.status}`);
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let partial = '';
          const onEvent = (ev: OrbEvent) => {
            if (runId !== runIdRef.current) return;
            const o = orbRef.current;
            if (ev.type === 'effort') o.effort = ev.level;
            else if ((ev as { type: string; status?: string }).type === 'firewall') {
              if ((ev as { status?: string }).status === 'blocked') {
                setBlockedUntil(Date.now() + 5000);
                orbBeat('errorAt');
              }
              pollRef.current?.();
            }
            else if (ev.type === 'tool') {
              o.tools = Math.max(0, o.tools + (ev.phase === 'start' ? 1 : -1));
              // Ultron is about to drive the PC: shrink the camera to a floating window.
              if (ev.phase === 'start' && visionRef.current && /^(browser_|desktop_|open_app|open_website)/.test(ev.name))
                visionMini.current?.();
            }
            else if (ev.type === 'error') {
              brainReportedError = true;
              orbBeat('errorAt');
              const detail: BrainErrorDetail | undefined = ev.detail;
              setErrorReport({
                message: detail?.message || 'Sorry, something went wrong there.',
                cause: detail?.cause,
                steps: detail?.steps,
                provider: detail?.provider,
                model: detail?.model || s.model,
                backend: 'ultron brain (/v1/ultron/reply/stream)',
                error: detail?.error,
              });
              // The wiring goes in the report's Diagnostics section, so a maintainer
              // sees provider/model/URLs without asking for them. Late by a moment:
              // it fills the panel that is already on screen.
              void fetchUltronDiagnostics().then((diagnostics) => {
                if (!diagnostics || runId !== runIdRef.current) return;
                setErrorReport((prev) => (prev ? { ...prev, diagnostics } : prev));
              });
            }
          };
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const { text: chunk, events, rest } = splitStatusFrames(partial + dec.decode(value, { stream: true }));
            partial = rest;
            events.forEach(onEvent);
            if (chunk) feed(chunk);
          }
          emptyResponse = !full && !brainReportedError;
        } catch {
          if (runId !== runIdRef.current) return;
        } finally {
          orbRef.current.tools = 0;
          pollRef.current?.(); // "vision mode" and similar commands show at once
        }
      }
      for (const [url, req, headers] of full || emptyResponse ? [] : routes) {
        try {
          for await (const { delta } of streamTokens(url, req, abort.signal, headers)) feed(delta);
          break;
        } catch (e) {
          if (runId !== runIdRef.current) return;
          if (full) break; // never splice a reply from two models
          lastError = (e as Error).message;
          // Insert the notice above the (still empty) reply line that deltas fill.
          const note: Line = { role: 'system', text: `Cloud unavailable, using local model (${(e as Error).message}).` };
          setLog((l) => [...l.slice(0, -1), note, l[l.length - 1]]);
        }
      }
      // Phone without the PC: each of its brains in turn, until one answers.
      const reasons: string[] = [];
      for (const route of alone) {
        setLocal(route.name === 'Gemma');
        try {
          // Gemma gets the short rules and no worked example: every word costs it time.
          const asked = route.name === 'Gemma' ? [{ role: 'system', content: systemPrompt(s, true) + looked + language }, ...historyRef.current.slice(-HISTORY_LIMIT)] : messages;
          for await (const delta of answer(route, asked, image, abort.signal)) {
            if (runId !== runIdRef.current) return;
            feed(delta);
          }
          if (full) break;
          reasons.push(`${route.name} had no answer.`);
        } catch (e) {
          if (runId !== runIdRef.current) return;
          if (full) break; // never splice a reply from two models
          reasons.push(why(route.name, e));
        }
      }
      if (image && reasons.length && !loadLink().google) reasons.push('A free Google key helps with photos: Settings, AI and keys.');
      if (alone.length && !full)
        setLog((l) => [...l.slice(0, -1), { role: 'system', text: [...new Set(reasons)].join(' ') }, l[l.length - 1]]);
      if (!full && runId === runIdRef.current) {
        historyRef.current.pop();
        if (!isSynced()) setLog((l) => l.slice(0, -1)); // standalone: keep the note saying why
        else if (emptyResponse) {
          // The server heard Ultron's own voice (from this or the desktop app) and
          // dropped it: take the misheard line back out, quietly.
          setLog((l) => [...l.slice(0, -2), { role: 'system', text: `Ignored “${text}” (my own voice).` }]);
        } else {
          // Nothing answered: say so plainly instead of blaming an echo.
          const reason = lastError ? ` (${lastError})` : '';
          setLog((l) => [
            ...l.slice(0, -1),
            { role: 'system', text: `No answer: the brain and its backups all failed${reason}. See desktop-services.log.` },
          ]);
        }
      }
      speak(pending);
      await playing;

      if (runId !== runIdRef.current) return;
      if (full) orbBeat('doneAt');
      orbRef.current.effort = 'easy';
      // History goes back to the cloud, so store it without the creator's name.
      historyRef.current.push({ role: 'assistant', content: cleanForSpeech(full) });
      if (full) void logTurn(text, cleanForSpeech(full, s.creator)); // PC and phone share it
      awakeRef.current = Date.now() + FOLLOW_UP_MS;
      markSpoke();
      setAwakeUntil(awakeRef.current);
      abortRef.current = null;
      pollRef.current?.();
      resume();
    },
    [go, orbBeat, playBrowser, playKokoro, relink, resume, say],
  );

  /** Speak a server event (fired reminder, morning brief) without asking the model. */
  const announce = useCallback(
    async (text: string) => {
      const runId = ++runIdRef.current;
      const s = settingsRef.current;
      const shown = cleanForSpeech(text, s.creator);
      say({ role: 'ultron', text: shown });
      spokenRef.current = shown;
      go('speaking');
      for (const part of shown.match(/[^.!?…।]+[.!?…।]*\s*/g) || [shown]) {
        if (runId !== runIdRef.current) return;
        if (s.engine !== 'browser') {
          const blob = await (s.engine === 'ultron'
            ? ultronSpeech(part)
            : synthesizeSpeech(part, { voiceId: s.kokoroVoice, speed: s.rate })).catch(() => null);
          if (blob) await playKokoro(blob, runId);
          else await playBrowser(part, runId);
        } else await playBrowser(part, runId);
      }
      markSpoke();
      if (runId === runIdRef.current) resume();
    },
    [go, playBrowser, playKokoro, resume, say],
  );

  // Reminders and the morning brief. While this page is listening it speaks
  // them and the background desktop app keeps its mic off (no double answers).
  useEffect(() => {
    const tick = () => {
      // While the setup records your voice the desktop app must not answer it either.
      const listening = hudListening(!!streamRef.current || tourRef.current !== null);
      fetch(`${hub()}/v1/ultron/events?client=hud&listening=${listening}`, { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!onPhone() && (d?.look === 'humanoid' || d?.look === 'orb')) setLookState(d.look);
          setPilot(d?.pilot_on ? d.pilot_status || 'ready' : '');
          if (typeof d?.pilot_clicks_used === 'number' || typeof d?.pilot_max_clicks === 'number') {
            setPilotClicks({
              used: Number(d?.pilot_clicks_used ?? 0),
              max: Number(d?.pilot_max_clicks ?? 5),
            });
          }
          if (Array.isArray(d?.pending_approvals)) setApprovals(d.pending_approvals);
          const bat = Number(d?.blocked_at ?? 0);
          if (blockedSeenRef.current >= 0 && bat > blockedSeenRef.current) setBlockedUntil(Date.now() + 5000);
          blockedSeenRef.current = bat;
          // "learn my voice" said to the desktop app: open the voice setup here
          const at = d?.voice_setup_at ?? 0;
          if (voiceSetupSeen.current >= 0 && at > voiceSetupSeen.current) setTour(VOICE);
          voiceSetupSeen.current = at;
          // "vision mode" / "exit vision mode", said here or to the desktop app
          const va = d?.vision_at ?? 0;
          // (the PC never opens the phone's camera: the phone hears its own commands)
          if (!onPhone() && visionSeen.current >= 0 && va > visionSeen.current) setVision(!!d?.vision_on);
          visionSeen.current = va;
          for (const ev of d?.events ?? []) {
            if (phaseRef.current === 'idle' || phaseRef.current === 'listening') void announce(ev.text);
            else say({ role: 'system', text: ev.text });
          }
        })
        .catch(() => undefined);
    };
    pollRef.current = tick;
    tick(); // at once, so the saved look (orb or humanoid) shows on open
    const id = setInterval(tick, 2000);
    return () => clearInterval(id);
  }, [announce, say]);

  /** Shared by both ears: filter noise, apply the wake word, then answer. */
  const handleHeard = useCallback(
    async (raw: string) => {
      let said = raw.trim();
      console.info('[ultron] heard:', JSON.stringify(said));
      // Always listening: speaking over Ultron interrupts it (echo of its own
      // voice was already filtered out by the recognizer).
      if (phaseRef.current === 'thinking' || phaseRef.current === 'speaking') {
        if (!settingsRef.current.bargeIn) return;
        // Only you stop it: a stop word, or words that are mostly not its own.
        if (!STOP_WORDS.test(said) && !isBargeIn(said, spokenRef.current)) return;
        interrupt();
      }
      // "stop" / "wait" just silences Ultron (already done above); no reply.
      if (STOP_WORDS.test(said)) return resume();
      const ignore = (why: string) => {
        if (said) setLog((l) => [...l, { role: 'system', text: `Ignored “${said}” (${why}).` }]);
        resume();
      };
      // Whisper hallucinates short filler on near-silence; ignore it.
      if (said.length < 2 || /^(thank you\.?|you\.?|bye\.?|\.+)$/i.test(said)) return ignore('sounded like noise');
      if (settingsRef.current.wakeWord) {
        // Only the first question needs "Wake up Pencil"; follow-ups within
        // FOLLOW_UP_MS (~20 s) of Pencil finishing a reply are heard directly.
        const awake = Date.now() < awakeRef.current;
        if (!awake && !hasWakePhrase(said)) return ignore('no “Wake up Pencil” wake phrase — turn it off in Settings to talk freely');
        if (!awake) orbBeat('wakeAt');
        said = stripWakePhrase(said) || 'Yes?';
      }
      await respond(said, true);
    },
    [interrupt, orbBeat, respond, resume],
  );
  heardRef.current = (said) => void handleHeard(said);
  bargeRef.current = () => {
    interrupt();
    resume();
  };

  const finishUtterance = useCallback(async () => {
    go('thinking');
    const draft = draftRef.current ?? transcribe();
    stopEars();
    if (!draft) return resume();
    try {
      const { said, owner } = await draft.heard;
      if (phaseRef.current !== 'thinking') return; // stopped meanwhile
      if (said && !owner.owner && !STOP_WORDS.test(said)) {
        say({ role: 'system', text: ignoredNote(said, owner) });
        return resume();
      }
      go('listening'); // nothing to interrupt: this is the question itself
      await handleHeard(said);
    } catch (e) {
      orbBeat('errorAt');
      say({ role: 'system', text: `Didn't catch that: ${(e as Error).message}` });
      resume();
    }
  }, [go, handleHeard, orbBeat, resume, say, stopEars, transcribe]);

  // ---------------------------------------------------------------- session
  /** Call this inside a tap: later, an iPhone refuses to make sound. */
  const wakeSound = useCallback(() => {
    const ctx = ctxRef.current ?? new AudioContext();
    ctxRef.current = ctx;
    void ctx.resume().catch(() => undefined);
    return ctx;
  }, []);

  const startMic = useCallback(async () => {
    try {
      const old = wakeSound();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const ctx = await awake(old);
      if (ctx !== old) outAnalyserRef.current = null; // it belonged to the old one
      ctxRef.current = ctx;
      const mic = ctx.createAnalyser();
      mic.fftSize = 1024;
      const src = ctx.createMediaStreamSource(stream);
      src.connect(mic);
      // Keep the last seconds of raw mic audio: the local ears cut the sentence out of
      // it, and the voice check gets exactly what the browser ears heard. ponytail: ScriptProcessor is deprecated but
      // needs no extra worklet file; AudioWorklet if browsers ever drop it.
      const tap = ctx.createScriptProcessor(4096, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      const ring: Ring = {
        buf: new Float32Array(ctx.sampleRate * RING_S),
        pos: 0,
        rate: ctx.sampleRate,
        stop: () => (src.disconnect(), tap.disconnect()),
      };
      tap.onaudioprocess = (e) => {
        const x = e.inputBuffer.getChannelData(0);
        for (let i = 0; i < x.length; i++) ring.buf[(ring.pos + i) % ring.buf.length] = x[i];
        ring.pos += x.length;
      };
      src.connect(tap);
      tap.connect(mute);
      mute.connect(ctx.destination);
      pcmRef.current?.stop();
      pcmRef.current = ring;
      streamRef.current = stream;
      micAnalyserRef.current = mic;
      vadRef.current.floor = 0.01;
      // Say so now rather than on the next 4 s poll: until the server knows, the
      // desktop app's own mic may take this same sentence and answer it twice (#227).
      pollRef.current?.();
      if (phaseRef.current === 'idle') resume();
    } catch (e) {
      orbBeat('errorAt');
      say({ role: 'system', text: `Microphone unavailable: ${(e as Error).message}` });
    }
  }, [orbBeat, resume, say, wakeSound]);

  const stopMic = useCallback(() => {
    stopEars();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    pcmRef.current?.stop();
    pcmRef.current = null;
    micAnalyserRef.current = null;
    if (phaseRef.current === 'listening') go('idle');
  }, [go, stopEars]);
  stopMicRef.current = stopMic;

  const shutdown = useCallback(() => {
    interrupt();
    stopMic();
    void ctxRef.current?.close();
    ctxRef.current = null;
    outAnalyserRef.current = null;
    go('idle');
  }, [go, interrupt, stopMic]);

  /** Core / Space: start listening, stop listening, or interrupt a reply. */
  const onCore = useCallback(() => {
    const p = phaseRef.current;
    if (p === 'thinking' || p === 'speaking') {
      interrupt();
      resume();
    } else if (onNativePhone()) {
      phoneEarsRef.current = !phoneEarsRef.current;
      if (!phoneEarsRef.current) stopNative();
      resume();
    } else if (streamRef.current) stopMic();
    else void startMic();
  }, [interrupt, resume, startMic, stopMic]);

  const ask = (t: string) => {
    interrupt();
    stopEars();
    if (onWebPhone()) wakeSound(); // a typed question may be the first tap: its answer needs sound too
    void respond(t);
  };
  const sendTyped = (e: React.FormEvent) => {
    e.preventDefault();
    const t = draft.trim();
    if (!t || t.startsWith('/')) return; // "/" only filters the tool menu
    setDraft('');
    setToolMenu(false);
    ask(t);
  };
  const savePhoneLink = (l: PhoneLink) => {
    setPhoneLink(l);
    saveLink(l);
    void relink();
  };
  // Gemma takes a while to load: start that now if it is the one that will answer.
  useEffect(() => {
    if (link !== 'standalone' || setup || !onNativePhone()) return;
    const warm = () => void warmGemma(loadLink());
    warm();
    window.addEventListener('offline', warm);
    return () => window.removeEventListener('offline', warm);
  }, [link, setup]);
  const quiet = phase === 'idle' && !flying && !(pilotCard || support || vision || sheet || showSettings || scan || setup);
  const [news, setNews] = useState<Notes | null>(null); // once after an update
  const updates = useUpdate(quiet && !news);
  useEffect(() => {
    if (updates.mine) setNews(unseenNotes(updates.mine));
  }, [updates.mine]);
  const showNews = !!news && quiet && !updates.open;
  const closeNews = () => (notesSeen(updates.mine), setNews(null));
  const goSettings = (page: SettingsPage | null) => (page ? setSettingsPage(page) : setShowSettings(false));
  useBack(onPhone() && (updates.open || showNews || !!pilotCard || !!support || vision || !!sheet || showSettings || scan || !!setup), () =>
    updates.open ? updates.close() : showNews ? closeNews() : support ? closeSupport() : pilotCard ? setPilotCard(null) : scan ? setScan(false) : setup === 'start' ? closeSetup() : setup ? setSetup('start') : showSettings ? goSettings(pageBefore(settingsPage)) : sheet ? setSheet(null) : setVision(false),
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select, .jv-tools, .jv-toolbtn');
      if (e.code === 'Space' && !typing) {
        e.preventDefault();
        onCore();
      } else if (e.key === 'Escape') {
        if (toolsOpen) {
          setToolMenu(false);
          if (draft.startsWith('/')) setDraft('');
        } else if (showSettings) setShowSettings(false);
        else if (savedLessons) setSavedLessons(null);
        else if (actions) setActions(null);
        else {
          shutdown();
          navigate('/');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, draft, navigate, onCore, savedLessons, showSettings, shutdown, toolsOpen]);

  useEffect(() => () => shutdown(), [shutdown]);
  // The setup's sentences start with "Ultron": don't answer them.
  useEffect(() => {
    if (tour !== null) {
      interrupt();
      stopMic();
    }
  }, [tour, interrupt, stopMic]);

  // Hands-free mode: auto-start listening once per session (and after the tour closes),
  // without overriding an explicit manual mute/stop later in the same session.
  const autoListenAttemptedRef = useRef(false);
  const toggleHandsFree = (next: boolean) => {
    update({ autoListen: next });
    if (!next) {
      autoListenAttemptedRef.current = false;
      if (streamRef.current || phoneEarsRef.current) stopMic();
      return;
    }
    if (
      shouldAutoStartMic({
        autoListen: true,
        tourOpen: tour !== null,
        onPhone: onPhone(),
        alreadyAttempted: false,
        micActive: !!streamRef.current || phoneEarsRef.current,
      })
    ) {
      autoListenAttemptedRef.current = true;
      void startMic();
    }
  };
  useEffect(() => {
    if (!settings.autoListen) {
      autoListenAttemptedRef.current = false;
      return;
    }
    if (
      shouldAutoStartMic({
        autoListen: !!settings.autoListen,
        tourOpen: tour !== null,
        onPhone: onPhone(),
        alreadyAttempted: autoListenAttemptedRef.current,
        micActive: !!streamRef.current || phoneEarsRef.current,
      })
    ) {
      autoListenAttemptedRef.current = true;
      void startMic();
    }
  }, [settings.autoListen, tour, startMic]);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    if (!HAS_BROWSER_VOICE) return () => clearInterval(id);
    const loadVoices = () => setVoices(speechSynthesis.getVoices());
    loadVoices();
    speechSynthesis.addEventListener('voiceschanged', loadVoices);
    return () => {
      clearInterval(id);
      speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    };
  }, []);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [log]);

  // ------------------------------------------------------- VAD + spectrum loop
  useEffect(() => {
    const canvas = canvasRef.current!;
    // The v3 neural orb needs WebGL2; without it (or if chosen in Settings) the classic web is drawn.
    const orb = settingsRef.current.orb === 'neural' ? NeuralOrb.create(canvas) : null;
    const g = orb ? null : canvas.getContext('2d');
    const buf = new Float32Array(1024);
    const mesh = orb ? null : makeMesh();
    const orbParams = new OrbParams();
    const orbDemo = new URLSearchParams(window.location.search).has('orbdemo'); // tour of every state
    let orbState: OrbState = 'idle';
    let orbSince = 0;
    let lastT = 0;
    let lastPhase = '';
    let raf = 0;

    const rms = (a: AnalyserNode | null) => {
      if (!a) return 0;
      a.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / buf.length);
    };

    const frame = (t: number) => {
      cancelAnimationFrame(raf); // the background ticker may call this too
      raf = requestAnimationFrame(frame);
      const p = phaseRef.current;
      const micLevel = rms(micAnalyserRef.current);

      if (p === 'listening' && earsOnRef.current) {
        const v = vadRef.current;
        const thr = Math.max(THRESHOLDS[settingsRef.current.sensitivity - 1] ?? 0.018, v.floor * 3);
        if (!v.speech) v.floor = v.floor * 0.98 + Math.min(micLevel, 0.05) * 0.02;
        if (micLevel > thr) {
          v.belowSince = 0;
          draftRef.current = null; // still talking: that wasn't the end
          if (!v.aboveSince) v.aboveSince = t;
          if (!v.speech && t - v.aboveSince > ONSET_MS) {
            const ring = pcmRef.current;
            v.speech = true;
            v.speechStart = t;
            v.speechFrom = ring ? Math.max(0, ring.pos - ring.rate * PRE_ROLL_S) : 0;
          }
        } else {
          v.aboveSince = 0;
          if (!v.belowSince) v.belowSince = t;
        }
        if (v.speech) {
          // Write it down during the pause, not after it. A sentence that reads as
          // finished is answered right then; "remind me to..." gets the full pause.
          const { pauseMs } = settingsRef.current;
          const quiet = v.belowSince ? t - v.belowSince : 0;
          if (quiet > DRAFT_MS && !draftRef.current && !draftsRef.current.busy()) draftRef.current = transcribe();
          const done = quiet > (draftRef.current?.finished ? finishedPauseMs(pauseMs) : pauseMs);
          if (done || t - v.speechStart > MAX_UTTERANCE_MS) void finishUtterance();
        }
      }

      // Browser voices expose no audio stream, so animate a synthetic level.
      const speakingLevel = outAnalyserRef.current && sourceRef.current
        ? rms(outAnalyserRef.current) * 4
        : 0.35 + 0.25 * Math.sin(t / 90) * Math.sin(t / 233);
      const target = p === 'speaking' ? speakingLevel : p === 'listening' ? micLevel * 6 : 0;
      levelRef.current += (Math.min(target, 1) - levelRef.current) * 0.25;
      const lvl = levelRef.current;

      // A phone short of memory takes the graphics away: start again on a new canvas, or the orb stays frozen.
      if (orb?.contextLost) {
        cancelAnimationFrame(raf);
        return setOrbRun((n) => n + 1);
      }
      // 30 frames a second is plenty on a phone, behind another window, and while thinking:
      // a local model answers on the same graphics chip.
      const calm = onPhone() || p === 'thinking' || !document.hasFocus();
      if (coveredRef.current || (calm && t - lastT < 30)) return;
      const dpr = Math.min(window.devicePixelRatio || 1, onPhone() ? 1.6 : 2);
      const size = canvas.clientWidth;
      if (canvas.width !== Math.round(size * dpr)) {
        canvas.width = canvas.height = Math.round(size * dpr);
      }

      if (orb && lookRef.current !== 'humanoid') {
        const o = orbRef.current;
        const tour = orbDemo ? demoFrame(t / 1000) : null;
        const state = tour?.state ?? resolveOrbState({ phase: p, effort: o.effort, tools: o.tools, wakeAt: o.wakeAt, doneAt: o.doneAt, errorAt: o.errorAt, now: t });
        if (state !== orbState) {
          orbState = state;
          orbSince = t;
        }
        const dt = lastT ? (t - lastT) / 1000 : 0;
        lastT = t;
        orb.render({
          t: t / 1000,
          dt,
          params: orbParams.step(state, dt),
          stateAge: (t - orbSince) / 1000,
          amp: tour ? tour.amp : p === 'speaking' ? lvl : 0,
          listen: tour ? tour.listen : p === 'listening' ? lvl : 0,
          sinceWake: tour ? tour.sinceWake : (t - o.wakeAt) / 1000,
          sinceDone: tour ? tour.sinceDone : (t - o.doneAt) / 1000,
          accent: ACCENTS[settingsRef.current.accent].c,
        });
        return;
      }
      if (!g || !mesh) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, size, size);
      const c = size / 2;
      const col = ACCENTS[settingsRef.current.accent].c;

      // Ultron's mind: synapses fire on each change of state, with the voice, and nonstop while thinking
      if (p !== lastPhase) {
        fire(mesh, p === 'thinking' ? 14 : p === 'idle' ? 2 : 8, 6);
        lastPhase = p;
      }
      const rate = p === 'thinking' ? 0.45 : p === 'idle' ? 0.012 : 0.03 + lvl * 0.9;
      if (Math.random() < rate) fire(mesh, 1 + Math.floor(lvl * 3), 4);
      drawSphere(g, mesh, c, size * 0.26, t, lvl, col);
    };
    raf = requestAnimationFrame(frame);
    // Animation frames stop in a background tab, which would stop voice detection
    // too. A worker's timer keeps running there.
    const ticker = new Worker(new URL('../lib/ticker.worker.ts', import.meta.url), { type: 'module' });
    ticker.onmessage = () => {
      if (document.hidden) frame(performance.now());
    };
    return () => {
      ticker.terminate();
      cancelAnimationFrame(raf);
      orb?.dispose();
    };
  }, [finishUtterance, stopEars, transcribe, settings.orb, orbRun]);

  // ------------------------------------------------------------------- view
  const accent = ACCENTS[settings.accent].c;
  const isBlocked = now.getTime() < blockedUntil;
  const listening = (!!streamRef.current || phoneEarsRef.current) && phase !== 'idle';
  const statusText = isBlocked
    ? 'Blocked'
    : {
        idle: 'Standby',
        listening:
          settings.wakeWord && now.getTime() >= awakeUntil
            ? 'Listening for “Wake up Pencil”'
            : settings.wakeWord
              ? `Listening · follow-up ${Math.max(0, Math.ceil((awakeUntil - now.getTime()) / 1000))}s`
              : 'Listening',
        thinking: 'Thinking',
        speaking: 'Speaking',
      }[phase];

  return (
    <div
      className={`jv ${onPhone() ? 'jv-phone' : ''} jv-${phase}${isBlocked ? ' jv-blocked' : ''} jv-look-orb ${vision && !onPhone() && visionFloat === 'none' ? 'jv-vision-full' : ''} ${vision && visionFloat === 'app' ? 'jv-vision-mini' : ''}`}
      style={{ '--acc': accent } as React.CSSProperties}
    >
      {vision && onPhone() && <PhoneVision cam={cam} onCam={setCam} onExit={() => setVision(false)} onAsk={ask} />}
      {vision && !onPhone() && (
        <VisionMode
          onExit={() => setVision(false)}
          onFloat={setVisionFloat}
          miniRef={visionMini}
          busy={phase === 'thinking' || phase === 'speaking'}
          onGesture={(g) => {
            if (g === 'stop') interrupt(); // open palm held while Pencil talks
            else void respond('What is this?'); // finger held up: ask about what's in view
          }}
        />
      )}
      <style>{CSS}</style>
      <div className="jv-grid" aria-hidden />
      {/* Credit on every launch and in every screen recording */}
      <div className="jv-splash" aria-hidden>
        <div className="jv-brand">P·E·N·C·I·L</div>
        <div className="jv-sub">Built on OpenUltron (Nitish) &amp; OpenJarvis</div>
        <div className="jv-sub jv-url">{REPO}</div>
      </div>

      {onPhone() ? (
        <PhoneHud
          phase={phase}
          linked={link === 'synced'}
          local={local}
          log={log}
          heard={heardLive}
          callMe={settings.callMe}
          look={look}
          vision={vision}
          pilot={flying}
          onPilot={tapPilot}
          draft={draft}
          sheet={sheet}
          onSheet={setSheet}
          waking={look === 'humanoid' && !headReady && !vision}
          update={!!updates.update}
          onLook={() => setLook(look === 'orb' ? 'humanoid' : 'orb')}
          onVision={() => setVision((v) => !v)}
          onSettings={() => (setSettingsPage('menu'), setShowSettings(true))}
          onCore={onCore}
          onDraft={setDraft}
          onAsk={ask}
          orb={<canvas key={`${settings.orb}${orbRun}`} ref={canvasRef} className="jv-canvas" />}
          activity={
            stats?.actions?.length ? (
              <ol className="jv-feed">
                {stats.actions.map((a) => (
                  <li key={a.ts}>
                    <b>{a.tool.replace(/_/g, ' ')}</b>
                    <time>{ago(a.ts)}</time>
                    <span>{a.result.replace(/^UNTRUSTED DATA from ([^:]+):.*/s, '$1')}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="ph-empty">{link === 'synced' ? 'Nothing yet. Ask me to do something on your PC.' : 'Link your PC in Settings to see what Ultron does there.'}</p>
            )
          }
          pc={
            stats && link === 'synced' ? (
              <>
                <div className="jv-meters">
                  <Meter label="Processor" pct={stats.cpu} value={`${Math.round(stats.cpu)}%`} spark={cpuHist} />
                  <Meter label="Memory" pct={(100 * stats.ram_used) / stats.ram_total} value={`${stats.ram_used} / ${stats.ram_total} GB`} />
                  {stats.gpu && <Meter label="Graphics" pct={stats.gpu.util} value={`${Math.round(stats.gpu.util)}%`} />}
                </div>
                <dl>
                  <dt>Brain</dt>
                  <dd>{stats.model ? stats.model.split('/').pop() : 'Cloud'}</dd>
                  <dt>Running for</dt>
                  <dd>{uptime(stats.uptime_s)}</dd>
                </dl>
              </>
            ) : (
              <p className="ph-empty">Link your PC in Settings to see how it’s doing.</p>
            )
          }
        />
      ) : (
      <>
      <header className="jv-top">
        <div>
          <div className="jv-brand">P·E·N·C·I·L</div>
          <div className="jv-sub">
            {link === 'pc' ? 'Desktop interface · online' : link === 'synced' ? 'Phone · linked to PC' : 'Phone · standalone'}
          </div>
          <a className="jv-credit" href={`https://${REPO}`} target="_blank" rel="noopener noreferrer">
            Built on OpenUltron &amp; OpenJarvis · {REPO}
          </a>
          {brain && (
            <div className="jv-deps" aria-label="Connections" title={healthTitle(brain)}>
              <span className={brain.ok ? 'ok' : 'bad'}>Brain: {brainName(brain)}</span>
              <span className={brain.omniroute.status === 'down' ? 'off' : 'ok'}>OmniRoute: {brain.omniroute.text}</span>
              <span className={brain.mode === 'none' ? 'bad' : 'ok'}>Mode: {modeName(brain.mode)}</span>
              <span className={brain.mic.status === 'problem' ? 'bad' : brain.mic.status === 'unknown' ? 'off' : 'ok'}>Mic: {micName(brain.mic.status)}</span>
            </div>
          )}
        </div>
        <div className="jv-top-right">
          {brain && brain.mode !== 'none' && (
            <span
              className={`jv-mode jv-mode-${brain.mode}`}
              title={
                brain.mode === 'local'
                  ? `Local only: answers come from ${brain.local_model ?? 'Ollama'} on this PC right now. A vision question still posts its picture to the cloud when a vision key is set.`
                  : brain.mode === 'cloud'
                    ? `Cloud only: prompts go to ${brain.provider ?? 'your provider'}; there is no local model to fall back on.`
                    : `Hybrid: ${brain.provider ?? 'cloud'} answers first; ${brain.local_model ?? 'the local model'} answers when it is unreachable.`
              }
            >
              {brain.mode === 'local' ? 'Local' : brain.mode === 'cloud' ? 'Cloud' : 'Hybrid'}
            </span>
          )}
          <div className="jv-clock" aria-label="Current time">
            <span>{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            <small>{now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</small>
          </div>
          <Tip text="Vision mode: show Pencil anything through your webcam" side="bottom">
            <button
              className={`jv-icon ${vision ? 'jv-icon-on' : ''}`}
              onClick={() => setVision((v) => !v)}
              aria-label={vision ? 'Exit vision mode' : 'Vision mode'}
              aria-pressed={vision}
            >
              <Eye size={18} />
            </button>
          </Tip>
          <Tip text="Lessons: corrections Pencil saved when you say “that was wrong, …”" side="bottom">
            <button className="jv-icon" onClick={openLessons} aria-label="Lessons">
              <BookOpen size={18} />
            </button>
          </Tip>
          <Tip text="Activity log: every tool Pencil used, newest first, with secrets hidden" side="bottom">
            <button className="jv-icon" onClick={openActions} aria-label="Activity log">
              <History size={18} />
            </button>
          </Tip>
          <Tip text="Settings: look, voice, language, privacy and which AI answers" side="bottom">
            <button className="jv-icon" onClick={() => setShowSettings(true)} aria-label="Settings">
              <Settings2 size={18} />
            </button>
          </Tip>
          <Tip text="Exit voice mode (Esc)" side="left">
            <button
              className="jv-icon"
              onClick={() => {
                shutdown();
                navigate('/');
              }}
              aria-label="Exit voice mode (Esc)"
            >
              <X size={18} />
            </button>
          </Tip>
        </div>
      </header>

      {isDown(dead) && (
        <div className="jv-dead" role="alert">
          <b>{BANNER.title}</b> {BANNER.hint} <code>{BANNER.command}</code>
        </div>
      )}

      <main className="jv-stage">
        <aside className={`jv-panel jv-log ${folded.log ? 'jv-folded' : ''}`} aria-label="Transcript">
          <button className="jv-fold" onClick={() => fold('log')} aria-expanded={!folded.log}>
            <h2>Transcript</h2>
            {folded.log && <span className="jv-sum">{[...log].reverse().find((l) => l.role !== 'system' && l.text)?.text ?? 'No messages yet'}</span>}
            <ChevronDown className="jv-chev" size={16} aria-hidden />
          </button>
          <div className="jv-body" inert={folded.log}>
          <div ref={logRef} className="jv-log-body" aria-live="polite">
            {!log.some((l) => l.role !== 'system') && <p className="jv-hint">{transcriptStandbyHint(!!settings.autoListen, !!settings.wakeWord)}</p>}
            {log.map((l, i) => (l.role !== 'system' || isIgnoredNote(l.text)) && (
              <p key={i} className={`jv-line jv-${l.role}`}>
                <b>{l.role === 'user' ? 'You' : l.role === 'ultron' ? 'Pencil' : 'System'}</b>
                {l.text || <span className="jv-dots" aria-label="thinking">···</span>}
              </p>
            ))}
            {errorReport && (
              <ErrorReportPanel report={errorReport} onDismiss={() => setErrorReport(null)} />
            )}
          </div>
          </div>
        </aside>

        <div className="jv-core-wrap">
          <button className="jv-core" onClick={onCore} aria-label={phase === 'idle' ? 'Start listening' : phase === 'listening' ? 'Stop listening' : 'Interrupt'}>
            <PencilLine phase={phase} blocked={isBlocked} levelRef={levelRef} accent={accent} />
            {/* hidden canvas kept mounted so mic VAD and audio-level loop keep running */}
            <canvas key={`${settings.orb}${orbRun}`} ref={canvasRef} className="jv-canvas" style={{ opacity: 0, pointerEvents: 'none' }} aria-hidden />
          </button>
          <div className="jv-status" role="status">
            <span className="jv-dot" />
            {statusText}
          </div>
          <div className="jv-mode-pills">
            {!onPhone() && (
              <Tip text="Hands-free mode: start listening automatically without pressing Space.">
                <button
                  className={`jv-vis-pill ${settings.autoListen ? 'jv-on' : ''}`}
                  onClick={() => toggleHandsFree(!settings.autoListen)}
                  aria-pressed={!!settings.autoListen}
                >
                  <Mic size={16} aria-hidden /> {settings.autoListen ? 'Hands-free on' : 'Hands-free'}
                </button>
              </Tip>
            )}
            <Tip text="Vision mode: show Pencil anything through your webcam (one frame per question).">
              <button className={`jv-vis-pill ${vision ? 'jv-on' : ''}`} onClick={() => setVision((v) => !v)} aria-pressed={vision}>
                <Eye size={16} aria-hidden /> {vision ? 'Exit vision' : 'Vision mode'}
              </button>
            </Tip>
            {!onPhone() && (
              <Tip text="Pilot mode: tell Pencil what to do and it drives your mouse and keyboard. Stop button, Esc twice, or mouse to a screen corner stops it.">
                <button
                  className={`jv-vis-pill ${pilot ? 'jv-on' : ''}`}
                  onClick={togglePilot}
                  aria-pressed={!!pilot}
                >
                  <Crosshair size={16} aria-hidden /> {pilot ? `Pilot · ${pilot.slice(0, 28)}` : 'Pilot mode'}
                </button>
              </Tip>
            )}
            {!onPhone() && pilot && (
              <Tip text="Immediately halt Pilot mode and cancel any active task approval.">
                <button
                  type="button"
                  className="jv-vis-pill"
                  onClick={() => void stopPilot()}
                  style={{
                    background: '#8b1e24',
                    color: '#fffdf8',
                    borderColor: '#8b1e24',
                    fontWeight: 600,
                  }}
                >
                  <Square size={14} aria-hidden /> Stop Pilot ({pilotClicks.used}/{pilotClicks.max})
                </button>
              </Tip>
            )}
          </div>
          <p className="jv-live" aria-live="polite">{heardLive && `“${heardLive}”`}</p>
        </div>

        <div className="jv-right">
        <aside className={`jv-panel jv-sys ${folded.sys ? 'jv-folded' : ''}`} aria-label="System status">
          <button className="jv-fold" onClick={() => fold('sys')} aria-expanded={!folded.sys}>
            <h2>System</h2>
            {folded.sys && stats && (
              <span className="jv-sum jv-sum-meters">
                <Meter mini label="CPU" pct={stats.cpu} />
                <Meter mini label="RAM" pct={(100 * stats.ram_used) / stats.ram_total} />
                {stats.gpu && <Meter mini label="GPU" pct={stats.gpu.util} />}
              </span>
            )}
            <ChevronDown className="jv-chev" size={16} aria-hidden />
          </button>
          <div className="jv-body" inert={folded.sys}>
          <div>
          {stats && (
            <div className="jv-meters">
              <Meter label="CPU" pct={stats.cpu} value={`${Math.round(stats.cpu)}%`} spark={cpuHist} />
              <Meter label="RAM" pct={(100 * stats.ram_used) / stats.ram_total} value={`${stats.ram_used} / ${stats.ram_total} GB`} />
              {stats.gpu && <Meter label="GPU" pct={stats.gpu.util} value={`${Math.round(stats.gpu.util)}%`} />}
              {stats.gpu && <Meter label="VRAM" pct={(100 * stats.gpu.vram_used) / stats.gpu.vram_total} value={`${stats.gpu.vram_used} / ${stats.gpu.vram_total} GB`} />}
            </div>
          )}
          {stats?.health && (
            <div className="jv-health">
              <Ring pct={stats.health.score} label="health" />
              <div className="jv-meters">
                {stats.health.items.map((i) => (
                  <div key={i.name} title={i.detail}><Meter label={i.name} pct={i.score} value={`${i.score}%`} warn="low" /></div>
                ))}
              </div>
            </div>
          )}
          <dl>
            <dt>Mode</dt>
            <dd title={brain ? brain.provider ?? undefined : undefined}>
              {!brain ? 'checking…' : brain.mode === 'local' ? 'Local only' : brain.mode === 'cloud' ? `Cloud · ${brain.provider ?? 'provider'}` : brain.mode === 'hybrid' ? `Hybrid · local ${brain.local_model ?? 'fallback'}` : 'No brain reachable'}
            </dd>
            <dt>Model</dt>
            <dd title={stats?.model}>{stats?.model ? stats.model.split('/').pop() : settings.model === 'ultron-free' ? 'Cloud · auto-fallback' : 'Local only'}</dd>
            {stats?.gpu && <><dt>Graphics</dt><dd>{stats.gpu.name}</dd></>}
            <dt>Speed</dt>
            <dd>{!stats ? 'connecting…' : stats.reply_ms ? `${(stats.reply_ms / 1000).toFixed(1)} s to first word` : 'no reply yet'}</dd>
            <dt>Ears</dt>
            <dd>{settings.ears === 'browser' ? `Browser · ${settings.lang}` : 'Whisper · local'}</dd>
            <dt>Voice</dt>
            <dd>{settings.engine === 'ultron' ? 'Pencil' : settings.engine === 'browser' ? pickBrowserVoice(settings.browserVoice)?.name.replace(/^Microsoft /, '') || 'Browser' : `Kokoro · ${settings.kokoroVoice}`}</dd>
            <dt>Uptime</dt>
            <dd>{stats ? uptime(stats.uptime_s) : 'connecting…'}</dd>
          </dl>
          </div>
          </div>
        </aside>

        <aside className={`jv-panel jv-now ${folded.now ? 'jv-folded' : ''}`} aria-label="What Pencil is doing" aria-live="polite">
          <button className="jv-fold" onClick={() => fold('now')} aria-expanded={!folded.now}>
            <h2>Now</h2>
            <span className="jv-sum"><span className={`jv-pulse jv-pulse-${phase}`} />{statusText}</span>
            <ChevronDown className="jv-chev" size={16} aria-hidden />
          </button>
          <div className="jv-body" inert={folded.now}>
          <div>
            {stats?.activity && <p className="jv-activity">{stats.activity}</p>}
            <ol className="jv-feed">
              {(stats?.actions ?? []).map((a) => (
                <li key={a.ts}>
                  <b>{a.tool.replace(/_/g, ' ')}</b>
                  <time>{ago(a.ts)}</time>
                  <span title={a.result}>{a.result.replace(/^UNTRUSTED DATA from ([^:]+):.*/s, '$1')}</span>
                </li>
              ))}
              {!stats?.actions?.length && <li className="jv-hint">Nothing yet. Ask me to do something.</li>}
            </ol>
          </div>
          </div>
        </aside>

        {stats?.test && (stats.test.state === 'running' || Date.now() / 1000 - (stats.test.end ?? 0) < 3600) && (
          <aside className={`jv-panel jv-test ${folded.test ? 'jv-folded' : ''}`} aria-label="Self test">
            <button className="jv-fold" onClick={() => fold('test')} aria-expanded={!folded.test}>
              <h2>Self test</h2>
              <span className={`jv-sum jv-test-${stats.test.state}`}>
                {stats.test.state === 'running' ? `${stats.test.done}${stats.test.total ? ` / ${stats.test.total}` : ''} · ${stats.test.section}` : `${stats.test.state} · ${stats.test.done} checks · ${Math.round(stats.test.took ?? 0)} s`}
              </span>
              <ChevronDown className="jv-chev" size={16} aria-hidden />
            </button>
            <div className="jv-body" inert={folded.test}>
            <div>
              <Meter
                warn="none"
                label={stats.test.state === 'running' ? `Running · ${stats.test.section}` : `Done · ${stats.test.state}`}
                pct={stats.test.state === 'running' ? (stats.test.total ? (100 * stats.test.done) / stats.test.total : 50) : 100}
                value={`${stats.test.done}${stats.test.total ? ` / ${stats.test.total}` : ''}`}
              />
              <ul className="jv-checks">
                {(stats.test.checks ?? []).map((c, i) => (
                  <li key={i} className={c.ok ? 'ok' : 'bad'} title={`${c.section}: ${c.name}`}>
                    <span aria-label={c.ok ? 'passed' : 'failed'}>{c.ok ? '✓' : '✗'}</span>{c.name}
                  </li>
                ))}
              </ul>
            </div>
            </div>
          </aside>
        )}

        {bounty.active && bounty.recent && (
          <aside className={`jv-panel jv-bounty ${folded.bounty ? 'jv-folded' : ''}`} aria-label="Bug bounty">
            <button className="jv-fold" onClick={() => fold('bounty')} aria-expanded={!folded.bounty}>
              <h2>Hunt · {bounty.active}</h2>
              {folded.bounty && <span className="jv-sum">{bounty.findings?.length ?? 0} findings</span>}
              <ChevronDown className="jv-chev" size={16} aria-hidden />
            </button>
            <div className="jv-body" inert={folded.bounty}>
            <div>
              <div className="jv-sev-row">
                {(['critical', 'high', 'medium', 'low', 'info'] as const)
                  .filter((sv) => bounty.counts?.[sv])
                  .map((sv) => (
                    <span key={sv} className={`jv-sev jv-sev-${sv}`}>{bounty.counts![sv]} {sv}</span>
                  ))}
                {!bounty.findings?.length && <span className="jv-hint">No findings yet</span>}
              </div>
              <ul className="jv-finds">
                {(bounty.findings ?? []).slice(0, 8).map((f, i) => (
                  <li key={i} className="jv-find">
                    <span className={`jv-sev-dot jv-sev-${f.severity}`} aria-label={f.severity} />
                    <span className="jv-find-title">{f.title}</span>
                    <span className="jv-find-target">{f.target}</span>
                  </li>
                ))}
              </ul>
            </div>
            </div>
          </aside>
        )}
        </div>
        {/* Fullscreen vision is the only place the captions render, and there the status
            line ("Listening for “Ultron”" or "Listening · follow-up 12s") is the only cue
            that voice is on. In the stage's own stack the captions sit above the input bar
            and push the status up instead of covering it (#250). */}
        {vision && !onPhone() && visionFloat === 'none' && (
          <div className="jv-captions" aria-live="polite">
            {[...log]
              .filter((l) => l.role !== 'system')
              .slice(-2)
              .map((l, i) => (
                <p key={i} className={`jv-cap jv-cap-${l.role}`}>
                  {l.text || '···'}
                </p>
              ))}
          </div>
        )}
      </main>

      <form className="jv-bar" onSubmit={sendTyped}>
        <Tip text={listening ? 'Stop listening' : 'Start listening (Space)'}>
          <button type="button" className={`jv-mic ${listening ? 'on' : ''}`} onClick={onCore} aria-label={listening ? 'Stop listening' : 'Start listening'}>
            {phase === 'speaking' || phase === 'thinking' ? <Square size={18} /> : listening ? <Mic size={20} /> : <MicOff size={20} />}
          </button>
        </Tip>
        <Tip text="Tools menu: everything Pencil can use, switched on or off. Type / to filter.">
          <button type="button" className="jv-icon jv-toolbtn" onClick={() => setToolMenu((o) => !o)} aria-label="Tools" aria-expanded={toolsOpen}>
            <LayoutGrid size={18} />
          </button>
        </Tip>
        {toolsOpen && (
          <div className="jv-tools" role="group" aria-label="Tools">
            {shownTools.length === 0 && <p>No matching tool.</p>}
            {[...new Set(shownTools.map((t) => t.group))].map((group) => (
              <section key={group}>
                <h3>{group}</h3>
                {shownTools
                  .filter((t) => t.group === group)
                  .map((t) => (
                    <div key={t.name} className={t.on ? '' : 'off'}>
                      <button type="button" onClick={() => pickTool(t.name)} disabled={!t.on} title={t.description}>
                        <b>{t.name.replace(/_/g, ' ')}</b>
                        <span>{t.description}</span>
                      </button>
                      <input type="checkbox" checked={t.on} onChange={(e) => switchTool(t.name, e.target.checked)} aria-label={`Enable ${t.name}`} />
                    </div>
                  ))}
              </section>
            ))}
          </div>
        )}
        <label className="sr-only" htmlFor="jv-input">Message Pencil</label>
        <input id="jv-input" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Type a command…" autoComplete="off" />
        <button type="submit" className="jv-icon" aria-label="Send" disabled={!draft.trim()}>
          <Send size={18} />
        </button>
      </form>
      </>
      )}

      {approvals.length > 0 && (
        <div
          role="alertdialog"
          aria-label="Firewall approval required"
          style={{
            position: 'fixed',
            bottom: 84,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 60,
            width: 'min(560px, calc(100vw - 32px))',
            background: '#fffbf3',
            border: '1.5px solid #a67c2e',
            borderRadius: 12,
            padding: '16px 18px',
            boxShadow: '0 14px 36px rgba(62,46,22,0.16)',
            color: '#231c14',
          }}
        >
          {approvals.slice(0, 1).map((a) => {
            const isPilotTask = a.kind === 'pilot_task';
            return (
            <div key={a.id}>
              <div style={{ fontFamily: 'Georgia, "Palatino Linotype", serif', fontSize: 15, letterSpacing: '0.04em', color: '#7d5b1c', marginBottom: 6 }}>
                {isPilotTask
                  ? `Pilot Task Approval · Up to ${a.max_clicks || 5} clicks`
                  : `Approval Requested · ${a.tool}`}
              </div>
              {isPilotTask ? (
                <div style={{ fontSize: 13.5, marginBottom: 10, lineHeight: 1.5 }}>
                  <div><b>Goal:</b> {a.goal || a.primary_reason}</div>
                  <div><b>Window:</b> {a.target_app || '(unclear)'}</div>
                  {Array.isArray(a.planned_steps) && a.planned_steps.length > 0 && (
                    <ol style={{ margin: '6px 0 8px 18px', padding: 0 }}>
                      {a.planned_steps.map((step, idx) => (
                        <li key={idx}>{step}</li>
                      ))}
                    </ol>
                  )}
                  <div style={{ fontSize: 11.5, color: '#6f624e' }}>
                    Send, delete, buy, submit, or unclear targets still ask separately. BLOCK stays blocked. Stop anytime with Stop Pilot, Esc twice, or moving the mouse to a screen corner.
                  </div>
                </div>
              ) : (
                <>
                  <div style={{ fontSize: 14, marginBottom: 8, lineHeight: 1.5 }}>{a.primary_reason}</div>
                  {Object.keys(a.args ?? {}).length > 0 && (
                    <pre style={{ fontSize: 11, background: '#f4ecdc', border: '1px solid rgba(166,124,46,0.25)', borderRadius: 6, padding: '6px 8px', maxHeight: 72, overflow: 'auto', margin: '0 0 12px', whiteSpace: 'pre-wrap', color: '#463826' }}>
                      {JSON.stringify(a.args)}
                    </pre>
                  )}
                </>
              )}
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  disabled={approvalBusy === a.id}
                  onClick={() => void decideApproval(a.id, true)}
                  style={{ background: '#a67c2e', color: '#fffdf8', border: 'none', borderRadius: 6, padding: '7px 16px', fontWeight: 600, cursor: 'pointer' }}
                >
                  {isPilotTask ? `Approve (up to ${a.max_clicks || 5} clicks)` : 'Approve'}
                </button>
                <button
                  type="button"
                  disabled={approvalBusy === a.id}
                  onClick={() => void decideApproval(a.id, false)}
                  style={{ background: '#8b1e24', color: '#fffdf8', border: 'none', borderRadius: 6, padding: '7px 16px', fontWeight: 600, cursor: 'pointer' }}
                >
                  Deny
                </button>
                {isPilotTask && (
                  <button
                    type="button"
                    onClick={() => void stopPilot()}
                    style={{ background: 'transparent', color: '#8b1e24', border: '1px solid #8b1e24', borderRadius: 6, padding: '6px 12px', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Stop Pilot
                  </button>
                )}
                <span style={{ fontSize: 11, color: '#6f624e' }}>
                  {a.rule_ids.join(', ')} (voice cannot approve)
                </span>
              </div>
            </div>
            );
          })}
        </div>
      )}

      {savedLessons && (
        <div className="jv-scrim" onClick={() => setSavedLessons(null)}>
          <aside className="jv-drawer jv-actions" role="dialog" aria-label="Saved lessons" onClick={(e) => e.stopPropagation()}>
            <div className="jv-drawer-head">
              <h2>Lessons</h2>
              <button className="jv-icon" onClick={() => setSavedLessons(null)} aria-label="Close lessons">
                <X size={18} />
              </button>
            </div>
            <p className="jv-hint">
              Saved locally when you say “that was wrong, …”. Advisory preferences only — lessons can never change Agent Firewall rules.
            </p>
            {lessonErr && <p className="jv-hint" style={{ color: '#8b1e24' }}>{lessonErr}</p>}
            {savedLessons.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <span className="jv-hint" style={{ margin: 0 }}>{savedLessons.length} saved</span>
                <button
                  type="button"
                  onClick={() => void clearAllLessons()}
                  style={{ background: 'transparent', color: '#8b1e24', border: '1px solid rgba(139,30,36,0.45)', borderRadius: 6, padding: '4px 10px', fontSize: 12, cursor: 'pointer' }}
                >
                  Clear all
                </button>
              </div>
            )}
            {savedLessons.length === 0 && <p className="jv-hint">No lessons saved yet. Say “that was wrong, …” to add one.</p>}
            <ol>
              {savedLessons.map((item) => (
                <li key={item.id}>
                  <div>
                    <b>{item.time || item.id}</b>
                    <button
                      type="button"
                      className="jv-icon"
                      aria-label={`Delete lesson ${item.id}`}
                      onClick={() => void deleteLesson(item.id)}
                      style={{ color: '#8b1e24', padding: 2 }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  <span>{item.text}</span>
                  {item.context && <span className="jv-hint" style={{ fontSize: 11.5 }}>after “{item.context}”</span>}
                </li>
              ))}
            </ol>
          </aside>
        </div>
      )}

      {actions && (
        <div className="jv-scrim" onClick={() => setActions(null)}>
          <aside className="jv-drawer jv-actions" role="dialog" aria-label="Activity log" onClick={(e) => e.stopPropagation()}>
            <div className="jv-drawer-head">
              <h2>Activity</h2>
              <button className="jv-icon" onClick={() => setActions(null)} aria-label="Close activity log">
                <X size={18} />
              </button>
            </div>
            <p className="jv-hint">Every tool Pencil used, newest first. Secrets and codes are hidden.</p>
            {actions.length === 0 && <p className="jv-hint">Nothing yet.</p>}
            <ol>
              {actions.map((a, i) => (
                <li key={i}>
                  <div>
                    <b>{a.tool}</b>
                    <time>
                      {new Date(a.ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · {a.channel}
                    </time>
                  </div>
                  {a.args !== '{}' && <code>{a.args}</code>}
                  <span>{a.result}</span>
                </li>
              ))}
            </ol>
          </aside>
        </div>
      )}

      {tour !== null && <UltronTour key={tour} start={tour} onClose={closeTour} />}
      {pilotCard && (
        <SupportBill
          bill={{ rows: [], total: 0 }}
          title="Pilot is a premium feature. You get it free."
          onClose={() => setPilotCard(null)}
          foot={<PilotButton state={pilotCard} onStart={() => (setPilotCard(null), setFlying(true))} />}
        >
          <a className="jv-reset" href={`https://${REPO}`} target="_blank" rel="noopener noreferrer">
            ⭐ Star on GitHub
          </a>
          <PilotAbout state={pilotCard} onRun={(task) => (setPilotCard(null), ask(task))} />
        </SupportBill>
      )}
      {support && tour === null && (
        <SupportBill bill={support} onClose={closeSupport}>
          <a className="jv-reset" href={`https://${REPO}`} target="_blank" rel="noopener noreferrer">
            ⭐ Star on GitHub
          </a>
          <Instagram className="jv-reset" />
          <a className="jv-later" href={`https://${REPO}#hall-of-fame`} target="_blank" rel="noopener noreferrer">
            Supporters join the Hall of fame ♥
          </a>
        </SupportBill>
      )}
      {setup && <PhoneSetup step={setup} onStep={setSetup} link={phoneLink} onSave={savePhoneLink} onScan={() => (setVision(false), setScan(true))} onClose={closeSetup} />}
      {scan && (
        <PhoneScan
          onExit={() => setScan(false)}
          onLink={(l) => {
            setScan(false);
            savePhoneLink({ ...phoneLink, ...l, standalone: false });
            if (setup) closeSetup();
          }}
        />
      )}
      {showSettings && onPhone() && (
        <PhoneSettings
          page={settingsPage}
          onPage={goSettings}
          settings={settings}
          update={update}
          onReset={() => (update(DEFAULTS), setLook(DEFAULTS.look))}
          onLook={(l, orb) => (update({ look: l, orb }), setLook(l))}
          accents={ACCENTS}
          pcVoices={KOKORO_VOICES}
          phoneVoices={voices}
          link={phoneLink}
          linked={link === 'synced'}
          onLink={setPhoneLink}
          onSave={savePhoneLink}
          onScan={() => (setVision(false), setScan(true))}
          onForget={() => (forgetPcKeys(), savePhoneLink({ ...phoneLink, address: '', key: '', standalone: !onWebPhone(), paid: '' }))}
          adhd={adhd}
          onAdhd={toggleAdhd}
          supporter={supporter}
          onKey={addKey}
          onSupport={() => (setShowSettings(false), openSupport())}
          updates={updates}
        />
      )}
      {showSettings && !onPhone() && (
        <div className="jv-scrim" onClick={() => setShowSettings(false)}>
          <aside className="jv-drawer" role="dialog" aria-label="Pencil settings" onClick={(e) => e.stopPropagation()}>
            <div className="jv-drawer-head">
              <h2>Settings</h2>
              <button className="jv-icon" onClick={() => setShowSettings(false)} aria-label="Close settings">
                <X size={18} />
              </button>
            </div>

            {adhd !== null && (
              <fieldset>
                <legend>Accessibility</legend>
                <label className="jv-check">
                  <input type="checkbox" checked={adhd} onChange={(e) => toggleAdhd(e.target.checked)} />
                  ADHD mode (short answers, the next step first, one step at a time)
                </label>
              </fieldset>
            )}

            <fieldset>
              <legend>Theme</legend>
              <div className="jv-swatches">
                {(Object.keys(ACCENTS) as Accent[]).map((k) => (
                  <button
                    key={k}
                    className={settings.accent === k ? 'on' : ''}
                    style={{ '--sw': ACCENTS[k].c } as React.CSSProperties}
                    onClick={() => update({ accent: k })}
                    aria-label={ACCENTS[k].label}
                    aria-pressed={settings.accent === k}
                  />
                ))}
              </div>
            </fieldset>

            <label>
              <span>Visual centerpiece</span>
              <Tip text="Pencil's original ivory and antique-gold single line: flat when idle, ripples when listening or speaking, loops when thinking, deep red ring on BLOCK.">
                <input value="One Gold Line (Ivory & Antique Gold)" readOnly aria-label="Visual centerpiece" />
              </Tip>
            </label>

            <label>
              <span>Brain</span>
              <Tip text="Cloud first asks the free cloud router first and falls back to the local Ollama model. Local only never sends your prompt off this PC (slower).">
                <select value={settings.model} onChange={(e) => update({ model: e.target.value as Settings['model'] })}>
                  <option value="ultron-free">Cloud first (fast, free, auto-fallback)</option>
                  <option value="qwen3.5:2b">Local only (private, slower)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Speech recognition</span>
              <Tip text="How your speech becomes text. Instant uses the browser recognizer (fast, audio goes to Microsoft/Google). Private runs Whisper locally (2–4 s slower, nothing leaves this PC).">
                <select value={settings.ears} onChange={(e) => update({ ears: e.target.value as Settings['ears'] })}>
                  <option value="browser">Instant (browser, live captions; audio goes to Microsoft/Google)</option>
                  <option value="whisper">Private (local Whisper, ~2–4 s slower)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Language you speak</span>
              <Tip text="The language you speak to Pencil in. Hindi makes Pencil reply in Hindi.">
                <select value={settings.lang} onChange={(e) => update({ lang: e.target.value as Settings['lang'] })}>
                  <option value="en-IN">English (India)</option>
                  <option value="en-GB">English (UK)</option>
                  <option value="en-US">English (US)</option>
                  <option value="hi-IN">Hindi (Pencil replies in Hindi)</option>
                  <option value="pt-BR">Português (Brasil)</option>
                </select>
              </Tip>
            </label>

            <label>
              <span>Voice engine</span>
              <Tip text="How Pencil sounds. Default is a British female Edge neural voice with the metallic effect off.">
                <select value={settings.engine} onChange={(e) => update({ engine: e.target.value as Settings['engine'] })}>
                  <option value="ultron">Pencil (British female, clean)</option>
                  {HAS_BROWSER_VOICE && <option value="browser">Instant (browser neural voices)</option>}
                  <option value="kokoro">Kokoro (local, ~3 s per sentence)</option>
                </select>
              </Tip>
            </label>

            {settings.engine === 'browser' ? (
              <label>
                Voice
                <select value={settings.browserVoice} onChange={(e) => update({ browserVoice: e.target.value })}>
                  <option value="">Auto (best British voice)</option>
                  {voices
                    .filter((v) => /^en/i.test(v.lang))
                    .map((v) => (
                      <option key={v.name} value={v.name}>
                        {v.name.replace(/^Microsoft /, '')} · {v.lang}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <label>
                Voice
                <select value={settings.kokoroVoice} onChange={(e) => update({ kokoroVoice: e.target.value })}>
                  {KOKORO_VOICES.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label>
              Speaking speed <output>{settings.rate.toFixed(2)}×</output>
              <input type="range" min="0.7" max="1.5" step="0.05" value={settings.rate} onChange={(e) => update({ rate: Number(e.target.value) })} />
            </label>

            <label>
              <span>Replies</span>
              <Tip text="How long Pencil's spoken answers are: short and snappy, or detailed.">
                <select value={settings.replyStyle} onChange={(e) => update({ replyStyle: e.target.value as Settings['replyStyle'] })}>
                  <option value="short">Short and snappy</option>
                  <option value="detailed">Detailed</option>
                </select>
              </Tip>
            </label>

            <label>
              Pencil calls you
              <input value={settings.callMe} onChange={(e) => update({ callMe: e.target.value })} placeholder="sir" />
            </label>

            <label>
              Created by (stays on this PC)
              <input value={settings.creator} onChange={(e) => update({ creator: e.target.value })} placeholder="Your name" />
            </label>

            <label>
              Pause before Pencil answers <output>{(settings.pauseMs / 1000).toFixed(1)} s</output>
              <input type="range" min="800" max="3000" step="100" value={settings.pauseMs} onChange={(e) => update({ pauseMs: Number(e.target.value) })} />
            </label>

            <label className="jv-check">
              <Tip text="While Pencil is speaking, start talking to interrupt it. Works best with headphones.">
                <input type="checkbox" checked={settings.bargeIn} onChange={(e) => update({ bargeIn: e.target.checked })} />
              </Tip>
              <span>Interrupt Pencil by talking over it (best with headphones)</span>
            </label>

            <label>
              Mic sensitivity <output>{['Noisy room', 'Low', 'Normal', 'High', 'Quiet room'][settings.sensitivity - 1]}</output>
              <input type="range" min="1" max="5" step="1" value={settings.sensitivity} onChange={(e) => update({ sensitivity: Number(e.target.value) })} />
            </label>

            <label className="jv-check">
              <Tip text="Pencil starts listening on its own after each reply, without pressing Space or the mic button.">
                <input type="checkbox" checked={!!settings.autoListen} onChange={(e) => toggleHandsFree(e.target.checked)} />
              </Tip>
              <span>Hands-free (start listening automatically without pressing Space)</span>
            </label>
            <label className="jv-check">
              <Tip text="Only start listening when you say “Wake up Pencil”. Follow-up questions within 20 seconds don’t need it again.">
                <input type="checkbox" checked={settings.wakeWord} onChange={(e) => update({ wakeWord: e.target.checked })} />
              </Tip>
              <span>Say “Wake up Pencil” to start (follow-ups within 20 s don’t need it)</span>
            </label>

            <fieldset>
              <legend>Your voice</legend>
              <button className="jv-reset" onClick={() => (setShowSettings(false), setTour(VOICE))}>
                Record my voice
              </button>
              <button
                className="jv-reset"
                onClick={() => {
                  // start fresh: delete the voiceprint, then record a new one
                  void fetch(hub() + '/v1/ultron/voice', { method: 'DELETE', headers: authHeaders() })
                    .catch(() => undefined)
                    .then(() => (setShowSettings(false), setTour(VOICE)));
                }}
              >
                Reset my voice and start fresh
              </button>
            </fieldset>
            <fieldset>
              <legend>Owner lock</legend>
              <label className="jv-check">
                <input type="checkbox" checked={locked} onChange={(e) => toggleOwner(e.target.checked)} />
                Lock this Pencil to me
              </label>
              <p className="jv-hint">
                On, only this window can change or restart Pencil. A copied build has no key, so it
                can’t claim to be yours. Off, Pencil runs open for anyone.
              </p>
            </fieldset>
            <fieldset>
              <legend>Phone</legend>
              <button
                className="jv-reset"
                onClick={() =>
                  void fetch('/v1/ultron/phone', { method: 'POST', headers: authHeaders() })
                    .then((r) => r.json())
                    .then(setPairing)
                }
              >
                Pair my phone
              </button>
              {pairing && (
                <p className="jv-hint jv-pair">
                  {pairing.address && <><LinkQr address={pairing.address} pairKey={pairing.key} /><br />On the phone: Ultron, Settings, Your PC, Linked to my PC, Scan the QR code. The phone also gets your AI keys (nothing else), so keep this code to yourself.<br /></>}
                  PC address: {pairing.address ?? 'install Tailscale, sign in, then press Pair again'}
                  <br />
                  Pairing key: <code>{pairing.key}</code>
                  {pairing.address && (
                    <>
                      <br />
                      {pairing.link.state === 'ready' && `This PC is ready for your phone (port ${pairing.port}).`}
                      {pairing.link.state === 'allow' && <>Tailscale needs your OK once: <a href={pairing.link.url} target="_blank" rel="noreferrer">open its page</a>, allow it, then press Pair again.</>}
                      {pairing.link.state === 'taken' && 'Another app already uses this PC’s Tailscale address, so Ultron left it alone. Your phone can’t connect until that app gives it up.'}
                      {pairing.link.state === 'manual' && <>Once, in a terminal on this PC: <code>tailscale serve --bg {pairing.port}</code></>}
                    </>
                  )}
                </p>
              )}
              {pairing?.address && (
                <details className="jv-hint jv-pair">
                  <summary>iPhone, or no app: use the web app</summary>
                  Scan this with the phone’s camera, or open the link on it. Tailscale must be on.
                  <br />
                  <LinkQr address={pairing.address} pairKey={pairing.key} web />
                  <br />
                  <code>{setupLink(pairing.address, pairing.key)}</code>
                  <br />
                  Then add the page to the Home Screen. An iPhone asks for the pairing key once more there. The web app gets no AI keys.
                </details>
              )}
              <button
                className="jv-reset"
                onClick={() => void fetch('/v1/ultron/phone', { method: 'DELETE', headers: authHeaders() }).then(() => setPairing(null))}
              >
                Unpair all phones
              </button>
              <p className="jv-hint">
                Unpairing blocks phones from this PC, but AI keys already copied stay on the phone. If a phone is lost, replace your AI keys.
              </p>
            </fieldset>
            <fieldset>
              <legend>Supporter</legend>
              {supporter ? (
                <p className="jv-hint">
                  ♥ Thank you, {supporter.who}. New features reach you first
                  {supporter.exp < '2090' ? `, until ${supporter.exp}` : ''}.
                </p>
              ) : (
                <>
                  <label>
                    Supporter key
                    <input
                      value={supKey}
                      onChange={(e) => (setSupKey(e.target.value), setSupError(''))}
                      placeholder="PRO1...."
                      spellCheck={false}
                    />
                  </label>
                  <button className="jv-reset" disabled={!supKey.trim()} onClick={() => void addKey(supKey)}>
                    Add key
                  </button>
                  <p className="jv-hint">
                    {supError ||
                      'Supporters get new features about six weeks before everyone else. Everything else stays free.'}
                  </p>
                </>
              )}
            </fieldset>
            <fieldset>
              <legend>Credits</legend>
              <p className="jv-hint">
                Made by Nitish: <Instagram />
              </p>
              <p className="jv-hint">
                Built on OpenJarvis and other open projects:{' '}
                <a href={`https://${REPO}#credits-openjarvis`} target="_blank" rel="noopener noreferrer">
                  see them all
                </a>
              </p>
            </fieldset>
            <button className="jv-reset" onClick={() => (setShowSettings(false), setTour(0))}>
              Replay the setup tour
            </button>
            <button className="jv-reset" onClick={() => update(DEFAULTS)}>
              Reset to defaults
            </button>
            <button className="jv-reset" onClick={() => (setShowSettings(false), openSupport())}>
              Support OpenUltron (upstream) ♥
            </button>
          </aside>
        </div>
      )}
      <UpdateSheet s={updates} />
      {showNews && <WhatsNew notes={news} onClose={closeNews} />}
    </div>
  );
}

/** The maker's Instagram. On the phone Android opens it: in the Instagram app, or else the browser. */
const Instagram = ({ className }: { className?: string }) => (
  <a
    className={className}
    href={`https://www.instagram.com/${INSTAGRAM}`}
    target="_blank"
    rel="noopener noreferrer"
    onClick={(e) => {
      if (!onNativePhone()) return;
      e.preventDefault();
      void openKeyPage('instagram').catch(() => undefined);
    }}
  >
    @{INSTAGRAM} on Instagram
  </a>
);

/** A labelled glowing bar; `spark` draws a history line in it, `mini` is the folded chip. */
/** What the brain is, said the way the user configured it: a model name when the PC
 * answers, the provider when the cloud does, and nothing at all when neither does. */
function brainName(h: { mode: string; provider: string | null; local_model: string | null }): string {
  if (h.mode === 'none') return 'none';
  const local = h.local_model ?? 'local model';
  return h.mode === 'local' ? local : h.mode === 'hybrid' ? `${h.provider ?? 'Cloud'} + ${local}` : (h.provider ?? 'Cloud');
}

/** The chip and the status line share these two words for the mode. */
function modeName(mode: string): string {
  return mode === 'local' ? 'local only' : mode === 'none' ? 'no brain' : mode;
}

function micName(status: string): string {
  return status === 'ok' ? 'ok' : status === 'problem' ? 'problem' : 'not reporting';
}

/** The long version of the status line, for the tooltip: what to do about each part. */
function healthTitle(h: { mode: string; omniroute: { status: string }; ollama: { status: string }; mic: { status: string } }): string {
  const parts = [
    h.mode === 'local'
      ? 'Local only: answers come from this PC right now.'
      : h.mode === 'none'
        ? 'No brain: start Ollama with a model pulled, or add a free AI key.'
        : `Mode: ${modeName(h.mode)}.`,
  ];
  if (h.ollama.status === 'down') parts.push('Ollama is not running: the offline model cannot answer.');
  if (h.ollama.status === 'empty') parts.push('Ollama is running but has no models: run ollama pull.');
  if (h.omniroute.status === 'down') parts.push('OmniRoute is not answering: the cloud cannot answer through it.');
  if (h.mic.status === 'problem') parts.push('The microphone reported a problem: see desktop.log.');
  return parts.join(' ');
}

/** "45s", "12m 5s", "3h 20m" for the Uptime row. */
function uptime(s: number): string {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

/** "12s ago", "4m ago" for the Now feed. */
function ago(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

/** A circular score gauge, for the system check's overall health. */
function Ring({ pct, label }: { pct: number; label: string }) {
  const c = 2 * Math.PI * 34;
  return (
    <div className={`jv-ring${pct < 60 ? ' jv-hot' : ''}`} role="img" aria-label={`${Math.round(pct)}% ${label}`}>
      <svg viewBox="0 0 80 80" aria-hidden>
        <circle cx="40" cy="40" r="34" className="bg" />
        <circle cx="40" cy="40" r="34" className="fg" strokeDasharray={`${(c * pct) / 100} ${c}`} />
      </svg>
      <b>{Math.round(pct)}<small>%</small></b><span>{label}</span>
    </div>
  );
}

function Meter({ label, pct, value, spark, mini, warn = 'high' }: { label: string; pct: number; value?: string; spark?: number[]; mini?: boolean; warn?: 'high' | 'low' | 'none' }) {
  const p = Math.max(0, Math.min(100, pct));
  // warn=high: a busy CPU is the worry; warn=low: a low health score is; none: progress
  const hot = (warn === 'high' && p > 85) || (warn === 'low' && p < 30) ? ' jv-hot' : '';
  const v = { '--v': `${p}%` } as React.CSSProperties;
  if (mini) return <span className={`jv-mini${hot}`} title={`${label} ${Math.round(p)}%`}><i>{label}</i><b style={v} /></span>;
  return (
    <div className={`jv-meter${hot}`}>
      <span>{label}</span><b>{value}</b>
      <div className="jv-track" style={v}>
        {spark && spark.length > 1 && (
          <svg viewBox="0 0 39 10" preserveAspectRatio="none" aria-hidden>
            <polyline points={spark.map((x, i) => `${i + 40 - spark.length},${10 - x / 10}`).join(' ')} />
          </svg>
        )}
      </div>
    </div>
  );
}

const CSS = `
.jv{--bg:#faf6ee;--panel:rgba(255,252,245,.86);--line:rgba(154,120,56,.28);--text:#231c14;--muted:#6f624e;--block:#8b1e24;
  --serif:Georgia,"Palatino Linotype","Book Antiqua","Times New Roman",serif;
  position:fixed;inset:0;display:flex;flex-direction:column;overflow:hidden;color:var(--text);
  background:radial-gradient(ellipse at 50% 42%,#fffdf8 0%,#f6efe0 58%,#ebe1cc 100%);
  font:15px/1.55 "Segoe UI Variable","Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.jv *{box-sizing:border-box}
.jv-grid{position:absolute;inset:14px;pointer-events:none;border:1px solid color-mix(in srgb,var(--acc) 22%,transparent);border-radius:18px;
  box-shadow:inset 0 0 0 6px transparent,inset 0 0 0 7px color-mix(in srgb,var(--acc) 10%,transparent)}
.jv-credit{display:block;margin-top:6px;font:11px/1 "Cascadia Mono",Consolas,monospace;letter-spacing:.06em;color:var(--muted);text-decoration:none;opacity:.85}
.jv-credit:hover{color:var(--acc);opacity:1}
.jv-deps{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:8px;font:11px/1.5 "Cascadia Mono",Consolas,monospace;color:var(--muted)}
.jv-deps span{white-space:nowrap}
.jv-deps .ok{color:color-mix(in srgb,var(--acc) 85%,#2f220c)}
.jv-deps .off{color:var(--muted);opacity:.8}
.jv-deps .bad{color:var(--block)}
.jv-panel.jv-bill{position:relative;display:grid;grid-template-columns:minmax(0,340px) minmax(0,1fr);gap:40px;align-items:center;width:min(900px,calc(100% - 32px));max-height:calc(100% - 32px);overflow-y:auto;padding:36px 40px;color:var(--text)}
.jv-panel.jv-bill::after{bottom:0;right:0}.jv-bill-x{position:absolute;top:12px;right:12px;z-index:1}
.jv-receipt{--z:7px;background:#fffdf8;color:#231c14;border:1px solid var(--line);font:13px/1.6 "Cascadia Mono",Consolas,monospace;padding:24px 24px 32px;transform:rotate(-1.5deg)}
.jv-receipt b{display:block;text-align:center;font:600 22px var(--serif);letter-spacing:.18em}.jv-receipt p{margin:0;text-align:center}
.jv-receipt dl{margin:12px 0 0;padding-top:12px;border-top:1px dashed var(--line)}.jv-receipt dl div{display:flex;justify-content:space-between;gap:12px}.jv-receipt dd{margin:0}
.jv-receipt .jv-owe{font-size:24px;font-weight:700;margin-bottom:6px}
.jv-bill-ask{display:flex;flex-direction:column;gap:14px;min-width:0}.jv-bill .jv-bill-ask h2{margin:0;font:600 30px/1.18 var(--serif);text-transform:none;color:var(--text);text-wrap:balance}
.jv-bill-ask p{margin:0;font-size:15px;color:var(--muted);overflow-wrap:anywhere}.jv-bill-ask img{width:150px;height:150px;flex:none;border-radius:10px}
.jv-tips{display:flex;gap:10px}.jv-tips button{flex:1;min-width:0;padding:10px 4px;border:1px solid var(--line);border-radius:10px;background:#fffdf8;color:var(--text);font:600 18px var(--serif);cursor:pointer}
.jv-tips small{display:block;font:400 12px "Segoe UI",system-ui,sans-serif;color:var(--muted)}.jv-tips button:first-child small{height:17px;line-height:17px}.jv-tips [aria-pressed=true]{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 12%,#fffdf8)}
.jv-bill-free{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding-top:14px;border-top:1px solid var(--line)}.jv-bill .jv-reset{display:inline-flex;align-items:center;justify-content:center;padding:0 16px;font-size:13px;text-decoration:none;color:var(--text)}
.jv-pay{display:flex;gap:18px;align-items:center}.jv-pay>div{display:flex;flex-direction:column;align-items:flex-start;gap:10px;min-width:0}
.jv-hint a{color:var(--acc)}.jv-later{align-self:flex-start;padding:0;background:none;border:none;color:var(--muted);text-decoration:underline dotted;cursor:pointer;font:inherit;font-size:13px}
@media(max-width:720px){.jv-panel.jv-bill{grid-template-columns:minmax(0,1fr);gap:12px;padding:16px 18px}.jv-receipt{width:calc(100% - 56px);padding:12px 16px 20px;font-size:11px;line-height:1.4}.jv-bill .jv-bill-ask h2{font-size:22px}}
.jv-panel.jv-bill-footed{display:block}.jv-bill-footed .jv-bill-ask{margin-top:12px}.jv-bill-foot{position:sticky;bottom:-16px;margin:12px -18px -16px;padding:10px 18px 14px;background:linear-gradient(transparent,#faf6ee 28%)}.jv-bill-foot .ph-start{width:100%;margin:0}
.jv-pair code{user-select:all;word-break:break-all;color:var(--acc)}
.jv-splash{position:fixed;inset:0;z-index:30;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:var(--bg);pointer-events:none;animation:jv-splash 2.4s ease forwards}
.jv-splash .jv-brand{font-size:38px}
.jv-splash .jv-url{text-transform:none;letter-spacing:.1em}
@keyframes jv-splash{0%,75%{opacity:1}100%{opacity:0;visibility:hidden}}
@media (prefers-reduced-motion:reduce){.jv-splash{display:none}}
.jv-top{position:relative;display:flex;justify-content:space-between;align-items:center;padding:24px 32px 16px;z-index:2}
.jv-brand{font:600 26px/1.1 var(--serif);letter-spacing:.34em;color:var(--text)}
.jv-sub{margin-top:6px;font:11px/1.2 "Cascadia Mono",Consolas,monospace;letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
.jv-top-right{display:flex;align-items:center;gap:10px}
.jv-clock{display:flex;flex-direction:column;align-items:flex-end;margin-right:8px;font-family:var(--serif);color:var(--text)}
.jv-clock span{font-size:22px;letter-spacing:.04em}
.jv-clock small{font:11px "Cascadia Mono",Consolas,monospace;color:var(--muted);text-transform:uppercase;letter-spacing:.12em}
.jv-mode{--mode:#2c4263;padding:6px 12px;border:1px solid color-mix(in srgb,var(--mode) 40%,transparent);
  border-radius:999px;background:color-mix(in srgb,var(--mode) 8%,#fffdf8);color:var(--mode);
  font:600 10px/1 "Cascadia Mono",Consolas,monospace;letter-spacing:.18em;text-transform:uppercase;white-space:nowrap}
.jv-mode-hybrid{--mode:#9c6e18}
.jv-mode-cloud{--mode:#2e6f4e}
.jv-icon{display:grid;place-items:center;width:42px;height:42px;border:1px solid var(--line);border-radius:999px;background:rgba(255,252,245,.75);color:var(--text);cursor:pointer;transition:background .2s,border-color .2s,color .2s}
.jv-icon:hover:not(:disabled){background:color-mix(in srgb,var(--acc) 12%,#fffdf8);border-color:var(--acc);color:var(--acc)}
.jv-icon:disabled{opacity:.38;cursor:default}
.jv button:focus-visible,.jv input:focus-visible,.jv select:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.jv-stage{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:0 32px;z-index:1}
.jv-dead{position:relative;z-index:5;flex:none;align-self:center;margin:2px 24px 0;max-width:min(680px,calc(100% - 48px));
  padding:9px 14px;border:1px solid color-mix(in srgb,var(--acc) 60%,transparent);border-radius:10px;
  background:#fff8ea;color:var(--text);font-size:13px;text-align:center}
.jv-dead b{color:var(--acc)}
.jv-dead code{margin-left:4px;padding:1px 5px;border-radius:5px;background:#efe6d4;font:12px "Cascadia Mono",Consolas,monospace}
.jv-panel{display:flex;flex-direction:column;min-height:0;padding:16px 18px;border:1px solid var(--line);border-radius:12px;background:var(--panel);backdrop-filter:blur(8px);box-shadow:0 12px 34px rgba(62,46,22,.07);position:relative;transition:padding .3s ease,box-shadow .3s ease}
.jv-panel::before,.jv-panel::after{content:"";position:absolute;width:12px;height:12px;border-color:var(--acc);border-style:solid;opacity:.75}
.jv-panel::before{top:-1px;left:-1px;border-width:1.5px 0 0 1.5px;border-top-left-radius:12px}
.jv-panel::after{bottom:-1px;right:-1px;border-width:0 1.5px 1.5px 0;border-bottom-right-radius:12px}
.jv-panel h2{margin:0 0 12px;font:600 17px/1.1 var(--serif);letter-spacing:.06em;color:var(--text)}
.jv-log{position:absolute;top:12px;left:32px;width:min(340px,26vw);max-height:calc(100% - 24px)}
.jv-right{position:absolute;top:12px;right:32px;bottom:12px;width:min(320px,25vw);display:flex;flex-direction:column;gap:12px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;padding-bottom:8px}
.jv-right>.jv-panel{flex:none}
.jv-log-body{overflow-y:auto;display:flex;flex-direction:column;gap:12px;padding-right:6px;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
.jv-line{flex:none;margin:0;font-size:15px;line-height:1.58;color:var(--text)}
.jv-line b{display:block;font:600 11px/1.6 "Cascadia Mono",Consolas,monospace;letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
.jv-ultron b{color:var(--acc)}
.jv-system{color:var(--block);font-size:13px}
.jv-hint{margin:0;color:var(--muted);font-size:14px}
.jv-dots{animation:jv-blink 1s steps(2) infinite}
.jv-sys{flex:none}
.jv-sys dd{font-size:12px;color:var(--text)}
.jv-sys dl{display:grid;grid-template-columns:auto 1fr;gap:5px 12px;margin:12px 0 0;padding-top:10px;border-top:1px solid var(--line);font-size:13px}
.jv-sys dt{color:var(--muted);font:10px/1.9 "Cascadia Mono",Consolas,monospace;letter-spacing:.14em;text-transform:uppercase}
.jv-sys dd{margin:0;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-sev-row{display:flex;flex-wrap:wrap;gap:6px;margin:2px 0 10px}
.jv-sev{font:600 10px/1 "Cascadia Mono",Consolas,monospace;letter-spacing:.08em;text-transform:uppercase;padding:4px 7px;border-radius:6px;border:1px solid currentColor;white-space:nowrap}
.jv-finds{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:7px;max-height:200px;overflow-y:auto}
.jv-find{flex:none;display:grid;grid-template-columns:10px 1fr auto;align-items:center;gap:8px;font-size:12px}
.jv-find-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-find-target{color:var(--muted);font:11px/1.4 "Cascadia Mono",Consolas,monospace;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-sev-dot{width:9px;height:9px;border-radius:50%;background:currentColor}
.jv-sev-critical{color:#8b1e24}.jv-sev-high{color:#b34721}.jv-sev-medium{color:#a67c2e}.jv-sev-low{color:#7d6b2d}.jv-sev-info{color:#2c4263}
.jv-core-wrap{display:flex;flex-direction:column;align-items:center;gap:14px}
.jv-core{position:relative;width:min(52vh,44vw,440px);aspect-ratio:1;padding:0;border:0;border-radius:50%;background:none;cursor:pointer;display:grid;place-items:center}
.pencil-line{width:100%;height:100%;display:block;overflow:visible}
.pencil-block-halo{animation:pencil-ring-pulse 1.6s ease-out infinite}
@keyframes pencil-ring-pulse{0%{opacity:.55;transform-origin:160px 160px;transform:scale(.96)}100%{opacity:0;transform-origin:160px 160px;transform:scale(1.12)}}
.jv-canvas{position:absolute;inset:0;width:100%;height:100%}
.jv-mode-pills{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}
.jv-vis-pill{display:inline-flex;align-items:center;gap:8px;padding:8px 16px;border-radius:999px;border:1px solid var(--line);
  background:rgba(255,252,245,.85);color:var(--text);font:600 11px/1 "Cascadia Mono",Consolas,monospace;letter-spacing:.12em;text-transform:uppercase;cursor:pointer;transition:all .2s}
.jv-vis-pill:hover,.jv-vis-pill.jv-on{background:var(--acc);border-color:var(--acc);color:#fffdf8}
.jv-icon-on{color:#fffdf8;background:var(--acc);border-color:var(--acc)}
.jv-vision-full{background:transparent}
.jv-vision-full .jv-grid{display:none}
.jv-vision-full .jv-stage{pointer-events:none;flex-direction:column;justify-content:flex-end;gap:14px;padding-bottom:14px}
.jv-vision-full .jv-stage>*{pointer-events:auto}
.jv-vision-full .jv-core,.jv-vision-full .jv-panel,.jv-vision-full .jv-right,.jv-vision-full .jv-live,.jv-vision-full .jv-credit,.jv-vision-full .jv-sub{display:none}
.jv-vision-full .jv-stage .jv-core-wrap{align-self:center;margin-bottom:6px}
.jv-vision-full .jv-status{background:rgba(250,246,238,.9);padding:6px 14px;border-radius:999px;border:1px solid var(--line)}
.jv-vision-full .jv-captions{pointer-events:none}
.jv-vision-full .jv-vis-help{bottom:104px}
.jv-vision-mini>:not(.jv-vis){display:none!important}
.jv-captions{z-index:2;width:min(760px,86vw);display:flex;flex-direction:column;gap:6px;align-items:center;pointer-events:none;text-align:center}
.jv-cap{margin:0;padding:8px 14px;border-radius:10px;background:rgba(255,252,245,.92);color:var(--text);border:1px solid var(--line);font-size:17px;line-height:1.4}
.jv-cap-user{font-size:14px;color:var(--muted)}
.jv-bar{z-index:1}
.jv-fold{display:flex;align-items:center;gap:10px;width:100%;min-height:28px;padding:0;border:0;background:none;color:var(--text);cursor:pointer;font:inherit;text-align:left}
.jv-fold h2{margin:0!important;flex:none}
.jv-chev{margin-left:auto;flex:none;color:var(--muted);transition:transform .35s cubic-bezier(.2,.8,.2,1)}
.jv-folded .jv-chev{transform:rotate(-90deg)}
.jv-fold:hover .jv-chev{color:var(--acc)}
.jv-sum{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:12px}
.jv-sum-meters{display:flex;gap:10px;justify-content:flex-end}
.jv-body{display:grid;grid-template-rows:minmax(0,1fr);flex:1;min-height:0;opacity:1;margin-top:12px;transition:grid-template-rows .4s cubic-bezier(.2,.8,.2,1),opacity .3s ease,margin-top .4s ease}
.jv-body>*{min-height:0;overflow:hidden}
.jv-body>.jv-log-body{overflow-y:auto}
.jv-folded .jv-body{grid-template-rows:minmax(0,0fr);opacity:0;margin-top:0}
.jv-meters{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}
.jv-meter:has(svg){grid-column:1/-1}
.jv-meter{display:grid;grid-template-columns:1fr auto;gap:5px 10px;align-items:baseline}
.jv-meter span{font:10px/1 "Cascadia Mono",Consolas,monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-meter b{font:600 12px/1 "Cascadia Mono",Consolas,monospace;color:var(--text);font-variant-numeric:tabular-nums}
.jv-track{grid-column:1/-1;position:relative;height:5px;border-radius:3px;background:color-mix(in srgb,var(--acc) 14%,transparent);overflow:hidden}
.jv-track::before{content:"";position:absolute;inset:0 auto 0 0;width:var(--v);border-radius:3px;background:linear-gradient(90deg,color-mix(in srgb,var(--acc) 65%,transparent),var(--acc));transition:width .8s cubic-bezier(.2,.8,.2,1)}
.jv-meter:has(svg) .jv-track{height:22px;background:color-mix(in srgb,var(--acc) 8%,transparent)}
.jv-meter:has(svg) .jv-track::before{display:none}
.jv-track svg{position:absolute;inset:0;width:100%;height:100%;fill:none;stroke:var(--acc);stroke-width:1.4;vector-effect:non-scaling-stroke}
.jv-hot b{color:var(--block)}
.jv-health{display:grid;grid-template-columns:64px 1fr;gap:12px;align-items:center;margin:14px 0 0;padding-top:12px;border-top:1px solid var(--line)}
.jv-health .jv-meters{grid-template-columns:1fr;gap:6px}
.jv-health .jv-meter{grid-template-columns:92px 1fr 36px;align-items:center;gap:8px}
.jv-health .jv-meter span{grid-column:1;grid-row:1;letter-spacing:.04em}
.jv-health .jv-meter b{grid-column:3;grid-row:1;text-align:right;font-size:11px}
.jv-health .jv-track{grid-column:2;grid-row:1;height:4px}
.jv-ring{position:relative;width:64px;aspect-ratio:1;display:grid;place-items:center;align-content:center}
.jv-ring svg{position:absolute;inset:0;transform:rotate(-90deg);fill:none;stroke-width:5}
.jv-ring .bg{stroke:color-mix(in srgb,var(--acc) 16%,transparent)}
.jv-ring .fg{stroke:var(--acc);stroke-linecap:round;transition:stroke-dasharray 1s cubic-bezier(.2,.8,.2,1)}
.jv-ring.jv-hot .fg{stroke:var(--block)}
.jv-ring b{font:600 17px/1 var(--serif);color:var(--text)}
.jv-ring small{font-size:11px;color:var(--muted)}
.jv-ring span{font:8px/1.6 "Cascadia Mono",Consolas,monospace;letter-spacing:.2em;text-transform:uppercase;color:var(--muted)}
.jv-checks{list-style:none;margin:12px 0 0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:5px 10px;max-height:190px;overflow-y:auto}
.jv-checks li{display:flex;gap:6px;align-items:center;min-width:0;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jv-checks li span{flex:none;width:14px;height:14px;display:grid;place-items:center;border-radius:50%;font-size:9px;color:#fffdf8;background:#2e6f4e}
.jv-checks li.bad{color:var(--text)}
.jv-checks li.bad span{background:var(--block);color:#fffdf8}
.jv-test-passed{color:#2e6f4e}
.jv-test-failed{color:var(--block)}
.jv-now .jv-sum{display:flex;align-items:center;gap:7px;color:var(--text)}
.jv-pulse{flex:none;width:7px;height:7px;border-radius:50%;background:var(--muted)}
.jv-pulse-listening,.jv-pulse-thinking,.jv-pulse-speaking{background:var(--acc);animation:jv-blink 1.1s ease-in-out infinite}
.jv-blocked .jv-pulse,.jv-blocked .jv-dot{background:var(--block)}
.jv-blocked .jv-status{color:var(--block)}
.jv-activity{margin:0 0 10px;padding:8px 10px;border-left:2px solid var(--acc);background:color-mix(in srgb,var(--acc) 8%,transparent);font-size:12px;line-height:1.5}
.jv-feed{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;max-height:200px;overflow-y:auto}
.jv-feed li{flex:none;display:grid;grid-template-columns:1fr auto;gap:2px 8px;padding-left:10px;border-left:1px solid var(--line)}
.jv-feed li:first-child{border-left-color:var(--acc)}
.jv-feed b{font:600 10px/1.4 "Cascadia Mono",Consolas,monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--acc)}
.jv-feed time{font:10px/1.4 "Cascadia Mono",Consolas,monospace;color:var(--muted)}
.jv-feed span{grid-column:1/-1;font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-hot .jv-track::before{background:var(--block)}
.jv-mini{display:flex;flex-direction:column;gap:3px;width:42px}
.jv-mini i{font:600 9px/1 "Cascadia Mono",Consolas,monospace;font-style:normal;letter-spacing:.12em;color:var(--muted)}
.jv-mini b{position:relative;height:4px;border-radius:2px;background:color-mix(in srgb,var(--acc) 16%,transparent);overflow:hidden}
.jv-mini b::before{content:"";position:absolute;inset:0 auto 0 0;width:var(--v);background:var(--acc)}
.jv-hot.jv-mini b::before{background:var(--block)}
.jv-folded{padding:11px 16px}
.jv-folded:hover{border-color:color-mix(in srgb,var(--acc) 55%,transparent)}
.jv-status{display:flex;align-items:center;gap:10px;font:600 13px/1 var(--serif);letter-spacing:.26em;text-transform:uppercase;color:var(--acc)}
.jv-live{min-height:1.6em;max-width:min(560px,80vw);margin:0;text-align:center;font-family:var(--serif);font-style:italic;font-size:18px;color:var(--text)}
.jv-dot{width:7px;height:7px;border-radius:50%;background:var(--acc)}
.jv-listening .jv-dot,.jv-speaking .jv-dot{animation:jv-blink 1.2s ease-in-out infinite}
.jv-bar{position:relative;display:flex;gap:10px;align-items:center;width:min(760px,calc(100% - 32px));margin:0 auto 28px;padding:8px;border:1px solid var(--line);border-radius:999px;background:var(--panel);backdrop-filter:blur(8px);box-shadow:0 8px 26px rgba(62,46,22,.08)}
.jv-tools{position:absolute;bottom:calc(100% + 10px);left:0;right:0;max-height:min(420px,50vh);overflow-y:auto;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:#fffdf8;box-shadow:0 16px 36px rgba(62,46,22,.14);z-index:9;text-align:left}
.jv-tools h3{margin:10px 0 4px;font:600 13px var(--serif);letter-spacing:.06em;color:var(--acc)}
.jv-tools section>div{display:flex;align-items:center;gap:10px}
.jv-tools section>div>button{flex:1;min-width:0;display:flex;gap:10px;align-items:baseline;padding:6px 4px;border:0;background:transparent;color:var(--text);text-align:left;cursor:pointer}
.jv-tools section>div>button:hover:not(:disabled),.jv-tools section>div>button:focus-visible{background:#f4ecdc}
.jv-tools b{flex:none;font-size:13px}
.jv-tools span{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:var(--muted)}
.jv-tools .off{opacity:.45}
.jv-tools input[type=checkbox]{flex:none;width:16px;height:16px;accent-color:var(--acc)}
.jv-bar input{flex:1;min-width:0;height:44px;padding:0 12px;border:0;background:transparent;color:var(--text);font:16px/1 inherit}
.jv-bar input::placeholder{color:var(--muted)}
.jv-bar input:focus-visible{outline:none}
.jv-bar:focus-within{border-color:var(--acc)}
.jv-mic{display:grid;place-items:center;width:44px;height:44px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--muted);cursor:pointer;transition:all .2s}
.jv-mic.on{background:var(--acc);color:#fffdf8;border-color:var(--acc)}
.jv-scrim{position:fixed;inset:0;background:rgba(46,35,20,.28);backdrop-filter:blur(2px);display:flex;justify-content:flex-end;z-index:10;animation:jv-fade .2s ease-out}
.jv-drawer{width:min(380px,100%);height:100%;overflow-y:auto;display:flex;flex-direction:column;gap:18px;padding:24px;background:#faf6ee;border-left:1px solid var(--line);box-shadow:-12px 0 36px rgba(62,46,22,.12);animation:jv-slide .25s ease-out}
.jv-drawer-head{display:flex;justify-content:space-between;align-items:center}
.jv-actions{width:min(520px,100%)}
.jv-actions ol{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.jv-actions li{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:#fffdf8;font-size:13px;line-height:1.45;color:var(--muted);overflow-wrap:anywhere}
.jv-actions li div{display:flex;justify-content:space-between;gap:8px}
.jv-actions b{color:var(--acc);font-weight:600}
.jv-actions time{font-size:12px}
.jv-actions code{font:12px/1.4 "Cascadia Mono",Consolas,monospace;color:var(--text)}
.jv-drawer h2{margin:0;font:600 22px/1.1 var(--serif);letter-spacing:.04em;color:var(--text)}
.jv-drawer label,.jv-drawer fieldset{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;border:0;font-size:14px;color:var(--muted)}
.jv-drawer legend{margin-bottom:8px;font:600 14px var(--serif);color:var(--text)}
.jv-drawer output{float:right;color:var(--text)}
.jv-drawer select,.jv-drawer label>input:not([type]){height:42px;padding:0 10px;border:1px solid var(--line);border-radius:8px;background:#fffdf8;color:var(--text);font-size:14px}
.jv-drawer input[type=range]{accent-color:var(--acc);height:28px}
.jv-check{flex-direction:row!important;align-items:center;gap:12px!important;min-height:42px;color:var(--text)!important}
.jv-check input{width:19px;height:19px;accent-color:var(--acc)}
.jv-swatches{display:flex;gap:12px}
.jv-swatches button{width:36px;height:36px;border-radius:50%;border:2px solid #fffdf8;outline:1px solid var(--line);background:var(--sw);cursor:pointer}
.jv-swatches button.on{outline:2px solid var(--text);outline-offset:2px}
.jv-reset{height:42px;border:1px solid var(--line);border-radius:8px;background:#fffdf8;color:var(--text);cursor:pointer;transition:all .15s}
.jv-reset:hover{border-color:var(--acc);color:var(--acc)}
.jv-tour-scrim{justify-content:center;align-items:center;z-index:20;background:rgba(46,35,20,.36)}
.jv-tour{width:min(560px,calc(100% - 32px));max-height:calc(100% - 48px);overflow-y:auto;gap:12px;padding:28px 30px;font-size:15px;line-height:1.58;color:var(--text);background:#fffdf8}
.jv-tour h2{margin:0;font:600 24px/1.2 var(--serif);letter-spacing:.03em;color:var(--text)}
.jv-tour p,.jv-tour ul{margin:0;color:var(--muted)}
.jv-tour ul{padding-left:20px;display:flex;flex-direction:column;gap:6px}
.jv-tour b{color:var(--text)}
.jv-tour kbd{padding:1px 6px;border:1px solid var(--line);border-radius:4px;background:#f4ecdc;font:12px "Cascadia Mono",Consolas,monospace;color:var(--text)}
.jv-tour-dots{display:flex;gap:6px}
.jv-tour-dots span{width:24px;height:3px;border-radius:2px;background:var(--line)}
.jv-tour-dots .done{background:color-mix(in srgb,var(--acc) 55%,transparent)}
.jv-tour-dots .on{background:var(--acc)}
.jv-tour-count{color:var(--muted);font-size:12px;letter-spacing:.08em}
.jv-tour-foot{display:flex;gap:10px;margin-top:8px}
.jv-tour-foot span{flex:1}
.jv-tour .jv-reset{padding:0 18px}
.jv-go{border-color:var(--acc)!important;color:#fffdf8!important;background:var(--acc)!important}
.jv-go:disabled{opacity:.4;cursor:default}
.jv-skills{margin:0;display:flex;flex-direction:column;gap:8px}
.jv-skills div{display:grid;grid-template-columns:130px 1fr;gap:12px}
.jv-skills dt{color:var(--acc);font:600 13px/1.5 var(--serif)}
.jv-skills dd{margin:0;color:var(--muted);font-size:14px;line-height:1.45}
.jv-skills small{display:block;color:var(--text);font-size:13px}
.jv-voice{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.jv-voice li{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--line);border-radius:10px}
.jv-voice li.next{border-color:color-mix(in srgb,var(--acc) 60%,transparent)}
.jv-voice li.rec{border-color:var(--acc);background:#fff8ea}
.jv-voice li.ok .jv-icon{color:#2e6f4e}
.jv-tip{position:relative;display:inline-flex}
.jv-tip-bubble{position:absolute;z-index:60;left:50%;bottom:calc(100% + 10px);transform:translateX(-50%) translateY(4px);width:max-content;max-width:260px;padding:8px 12px;border:1px solid var(--acc);border-radius:8px;background:#fffdf8;color:var(--text);font:13px/1.4 "Segoe UI Variable","Segoe UI",system-ui,sans-serif;pointer-events:none;opacity:0;visibility:hidden;transition:opacity .15s ease,transform .15s ease,visibility .15s;box-shadow:0 8px 24px rgba(62,46,22,.14)}
.jv-tip:hover>.jv-tip-bubble,.jv-tip:has(:focus-visible)>.jv-tip-bubble{opacity:1;visibility:visible;transform:translateX(-50%) translateY(0)}
.jv-tip-bottom>.jv-tip-bubble{top:calc(100% + 10px);bottom:auto;transform:translateX(-50%) translateY(-4px)}
.jv-tip-bottom:hover>.jv-tip-bubble,.jv-tip-bottom:has(:focus-visible)>.jv-tip-bubble{transform:translateX(-50%) translateY(0)}
.jv-tip-left>.jv-tip-bubble{left:auto;right:calc(100% + 10px);top:50%;bottom:auto;transform:translateX(4px) translateY(-50%)}
.jv-tip-left:hover>.jv-tip-bubble,.jv-tip-left:has(:focus-visible)>.jv-tip-bubble{transform:translateX(0) translateY(-50%)}
.jv-tip-right>.jv-tip-bubble{left:calc(100% + 10px);top:50%;bottom:auto;transform:translateX(-4px) translateY(-50%)}
.jv-tip-right:hover>.jv-tip-bubble,.jv-tip-right:has(:focus-visible)>.jv-tip-bubble{transform:translateX(0) translateY(-50%)}
.jv-drawer label{position:relative}
.jv-drawer .jv-tip{display:flex;flex-direction:column;gap:8px;position:static}
.jv-drawer .jv-check .jv-tip{flex-direction:row;align-items:center;gap:12px}
.jv-drawer .jv-tip-bubble{max-width:240px}
.jv-voice-line{flex:1;min-width:0;color:var(--text)}
.jv-voice-rec{width:100%;color:var(--acc);animation:jv-blink 1s infinite}
.jv-voice-actions{display:flex;gap:10px}
.jv-voice-wait{margin:0;color:var(--muted);font-size:14px;line-height:1.45}
.jv-voice-status{min-height:1.5em;color:var(--text)!important}
.jv .jv-error{--color-text:var(--text);--color-text-secondary:var(--muted);--color-bg-tertiary:#f4ecdc;--color-border:var(--line)}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@keyframes jv-blink{50%{opacity:.4}}
@keyframes jv-fade{from{opacity:0}}
@keyframes jv-slide{from{transform:translateX(30px);opacity:0}}
@media (max-width:1023px){
  .jv-stage{flex-direction:column;padding:0 16px;gap:8px}
  .jv-right{display:none}
  .jv-log{position:static;order:2;width:100%;max-height:28vh}
  .jv-core{width:min(70vw,44vh)}
  .jv-clock{display:none}
}
@media (prefers-reduced-motion:reduce){
  .pencil-block-halo,.jv-dots,.jv-dot,.jv-pulse{animation:none!important}
  .jv-scrim,.jv-drawer{animation:none}
}
`;
