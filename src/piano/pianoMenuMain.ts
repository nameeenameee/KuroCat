import { copyTextToClipboard as copyPlainTextToClipboard } from '../clipboardText';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  getBuiltinPieceCatalog,
  type BuiltinPieceEntry,
  type PianoPlayMode,
} from './pianoAudio';
import { AGENT_AUTOTEACH_PROMPT, AI_COMPOSER_PROMPT } from './pianoImport';
import {
  getDifficultyLabel,
  getKeymapLabel,
  type RhythmDifficulty,
  type RhythmKeymap,
  type RhythmLaneCount,
} from './pianoRhythm';
import {
  PIANO_PANEL_CLOSED_EVENT,
  PIANO_PANEL_CMD_EVENT,
  PIANO_PANEL_READY_EVENT,
  PIANO_PANEL_STATE_EVENT,
  type PianoPanelCommand,
  type PianoPanelStatePayload,
} from './pianoMenuTypes';
import {
  PIANO_HISTORY_CHANGED_EVENT,
  clearPianoHistory,
  deletePianoHistory,
  formatHistoryTime,
  listPianoHistory,
  type PianoHistoryRecord,
} from './pianoHistory';

type CatalogCategoryFilter = 'all' | BuiltinPieceEntry['category'] | 'custom';
type MainPanelTab = 'songs' | 'ai' | 'stage' | 'history';
type HistoryFilter = 'all' | 'current' | 'best';

const isTauriRuntime =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const catalog: BuiltinPieceEntry[] = getBuiltinPieceCatalog();

let state: PianoPanelStatePayload = {
  stageKind: '3d',
  breedId: 'black',
  locale: navigator.language || 'zh-CN',
  pieceKey: catalog[0]?.id ?? 'fur-elise',
  mode: 'listen',
  playOrder: 'shuffle',
  camera: 'recital',
  freeOrbit: false,
  attire: 'white-tie',
  finish: 'ebony',
  pianoVol: 0.85,
  rhythm: null,
  customPieces: [],
  importHint: '',
  importHintIsErr: false,
};

type AiImportTab = 'ai' | 'file';
type CopiedPromptKind = 'prompt' | 'mcp' | null;

const COPY_ICON_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="5.5" y="5.5" width="8" height="8" rx="1.6"></rect>' +
  '<path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6"></path>' +
  '</svg>';

const CHECK_ICON_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M3.2 8.4 6.5 11.7 13 4.8"></path>' +
  '</svg>';

const EQ_HTML = '<span class="kc-pm-eq" aria-hidden="true"><i></i><i></i><i></i></span>';
const AI_GUIDE_DISMISSED_KEY = 'kurocat_piano_ai_teach_guide_dismissed_v1';

function loadAiGuideDismissed(): boolean {
  try {
    if (import.meta.env.DEV && window.location.search.includes('resetAiGuide=1')) {
      window.localStorage.removeItem(AI_GUIDE_DISMISSED_KEY);
      return false;
    }
    return window.localStorage.getItem(AI_GUIDE_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function saveAiGuideDismissed(): void {
  try {
    window.localStorage.setItem(AI_GUIDE_DISMISSED_KEY, '1');
  } catch {
    // ignore storage quota errors
  }
}

let hasReceivedState = false;
let activeMainTab: MainPanelTab = 'songs';
let aiGuideDismissed = loadAiGuideDismissed();
let aiImportTab: AiImportTab = 'ai';
let copiedPromptKind: CopiedPromptKind = null;
let copiedResetTimer: number | null = null;
let activeCategory: CatalogCategoryFilter = 'all';
let searchQuery = '';
let hasAutoScrolledInitialTrack = false;
let isEditMode = false;

// Hint banner state: local copy-toast vs remote state.importHint
let localHintText = '';
let localHintIsErr = false;
let lastRemoteHintText = '';
let lastRemoteHintIsErr = false;

// Pending import trackers so we clear JSON draft / jump to custom category on success
let pendingPasteImport = false;
let pendingFileImport = false;
let pendingPrevCustomSig = '';
let pendingPrevPieceKey = '';

// Volume slider drag guard & throttle so incoming state never fights user dragging
let isVolDragging = false;
let volEmitTimer: number | null = null;
let pendingVolValue: number | null = null;

// Grid render signature so pieceKey-only updates toggle `.selected` without scroll jump
let lastGridRenderSig = '';
let lastCatRenderSig = '';

// DOM handles
const fileInputEl = document.getElementById('pm-file-input') as HTMLInputElement;
const headEl = document.getElementById('pm-head') as HTMLDivElement;
const titleEl = document.getElementById('pm-title') as HTMLSpanElement;
const countBadgeEl = document.getElementById('pm-count-badge') as HTMLSpanElement;
const navSongsEl = document.getElementById('pm-nav-songs') as HTMLButtonElement;
const navAiEl = document.getElementById('pm-nav-ai') as HTMLButtonElement;
const navStageEl = document.getElementById('pm-nav-stage') as HTMLButtonElement;
const navHistoryEl = document.getElementById('pm-nav-history') as HTMLButtonElement;
const viewHistoryEl = document.getElementById('pm-view-history') as HTMLDivElement;
const histSummaryEl = document.getElementById('pm-hist-summary') as HTMLDivElement;
const histFiltersEl = document.getElementById('pm-hist-filters') as HTMLDivElement;
const histListEl = document.getElementById('pm-hist-list') as HTMLDivElement;
const histClearEl = document.getElementById('pm-hist-clear') as HTMLButtonElement;
const closeBtnEl = document.getElementById('pm-close-btn') as HTMLButtonElement;
const hintEl = document.getElementById('pm-hint') as HTMLDivElement;
const shellEl = document.querySelector<HTMLDivElement>('.kc-pm-shell');
const aiGuideEl = document.getElementById('pm-ai-guide') as HTMLDivElement | null;
const aiGuideArrowEl = document.getElementById('pm-ai-guide-arrow') as HTMLSpanElement | null;
const aiGuideMainEl = document.getElementById('pm-ai-guide-main') as HTMLButtonElement | null;
const aiGuideCloseEl = document.getElementById('pm-ai-guide-close') as HTMLButtonElement | null;

const viewSongsEl = document.getElementById('pm-view-songs') as HTMLDivElement;
const viewAiEl = document.getElementById('pm-view-ai') as HTMLDivElement;
const viewStageEl = document.getElementById('pm-view-stage') as HTMLDivElement;

const orderBtnEl = document.getElementById('pm-order-btn') as HTMLButtonElement;
const editBtnEl = document.getElementById('pm-edit-btn') as HTMLButtonElement;
const catRowEl = document.getElementById('pm-cat-row') as HTMLDivElement;
const searchInputEl = document.getElementById('pm-search-input') as HTMLInputElement;
const searchClearEl = document.getElementById('pm-search-clear') as HTMLButtonElement;
const gridEl = document.getElementById('pm-grid') as HTMLDivElement;

const aiTabAiEl = document.getElementById('pm-ai-tab-ai') as HTMLButtonElement;
const aiTabFileEl = document.getElementById('pm-ai-tab-file') as HTMLButtonElement;
const aiPaneAiEl = document.getElementById('pm-ai-pane-ai') as HTMLDivElement;
const aiPaneFileEl = document.getElementById('pm-ai-pane-file') as HTMLDivElement;
const step1LabelEl = document.getElementById('pm-step1-label') as HTMLSpanElement;
const step1MetaEl = document.getElementById('pm-step1-meta') as HTMLSpanElement;
const step2LabelEl = document.getElementById('pm-step2-label') as HTMLSpanElement;
const step2MetaEl = document.getElementById('pm-step2-meta') as HTMLSpanElement;
const btnFileEl = document.getElementById('pm-btn-file') as HTMLButtonElement;
const fileTitleEl = document.getElementById('pm-file-title') as HTMLSpanElement;
const fileSubEl = document.getElementById('pm-file-sub') as HTMLSpanElement;
const btnMcpEl = document.getElementById('pm-btn-mcp') as HTMLButtonElement;
const mcpNameEl = document.getElementById('pm-mcp-name') as HTMLSpanElement;
const mcpBadgeEl = document.getElementById('pm-mcp-badge') as HTMLSpanElement;
const mcpSubEl = document.getElementById('pm-mcp-sub') as HTMLSpanElement;
const btnPromptEl = document.getElementById('pm-btn-prompt') as HTMLButtonElement;
const promptNameEl = document.getElementById('pm-prompt-name') as HTMLSpanElement;
const promptBadgeEl = document.getElementById('pm-prompt-badge') as HTMLSpanElement;
const promptSubEl = document.getElementById('pm-prompt-sub') as HTMLSpanElement;
const aiTextareaEl = document.getElementById('pm-ai-textarea') as HTMLTextAreaElement;
const aiSubmitEl = document.getElementById('pm-ai-submit') as HTMLButtonElement;

const cardModeTitleEl = document.getElementById('pm-card-mode-title') as HTMLSpanElement;
const cardRhythmTitleEl = document.getElementById('pm-card-rhythm-title') as HTMLSpanElement;
const cardStageTitleEl = document.getElementById('pm-card-stage-title') as HTMLSpanElement;
const cardVolTitleEl = document.getElementById('pm-card-vol-title') as HTMLSpanElement;
const modeRowEl = document.getElementById('pm-mode-row') as HTMLDivElement;
const modeDescEl = document.getElementById('pm-mode-desc') as HTMLDivElement;
const modeBtns = Array.from(
  modeRowEl.querySelectorAll<HTMLButtonElement>('[data-mode]'),
);

const rhythmCardEl = document.getElementById('pm-rhythm-card') as HTMLDivElement;
const rhythmRowEl = document.getElementById('pm-rhythm-row') as HTMLDivElement;
const laneBtns = Array.from(
  rhythmRowEl.querySelectorAll<HTMLButtonElement>('[data-lanes]'),
);
const rhythmKeymapBtnEl = document.getElementById('pm-rhythm-keymap') as HTMLButtonElement;
const rhythmDiffBtnEl = document.getElementById('pm-rhythm-diff') as HTMLButtonElement;
const rhythmClipBtnEl = document.getElementById('pm-rhythm-clip') as HTMLButtonElement;
const rhythmAssistBtnEl = document.getElementById('pm-rhythm-assist') as HTMLButtonElement;

const camBtnEl = document.getElementById('pm-cam-btn') as HTMLButtonElement;
const orbitBtnEl = document.getElementById('pm-orbit-btn') as HTMLButtonElement;
const attireBtnEl = document.getElementById('pm-attire-btn') as HTMLButtonElement;
const finishBtnEl = document.getElementById('pm-finish-btn') as HTMLButtonElement;
const volWrapEl = document.getElementById('pm-vol-wrap') as HTMLLabelElement;
const volSliderEl = document.getElementById('pm-vol-slider') as HTMLInputElement;
const volPctEl = document.getElementById('pm-vol-pct') as HTMLSpanElement;

const nowBtnEl = document.getElementById('pm-now-btn') as HTMLButtonElement;
const nowTitleEl = document.getElementById('pm-now-title') as HTMLSpanElement;
const footModeBtnEl = document.getElementById('pm-foot-mode') as HTMLButtonElement;
const footVolSliderEl = document.getElementById('pm-foot-vol-slider') as HTMLInputElement;

function isZh(): boolean {
  return (state.locale || navigator.language || 'zh-CN')
    .toLowerCase()
    .startsWith('zh');
}

function formatDurationMMSS(sec: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function shortKeymapChip(km: RhythmKeymap): string {
  if (km === 'qwer') return 'QWER';
  if (km === 'wasd') return 'WASD';
  return 'DFJK';
}

function shortDifficultyChip(diff: RhythmDifficulty, zh: boolean): string {
  if (diff === 'easy') return zh ? '🌸 轻松' : '🌸 Easy';
  if (diff === 'halfbeat') return zh ? '🎵 1拍2音' : '⚡ Half';
  if (diff === 'master') return zh ? '🔥 大师' : '🔥 Pro';
  return zh ? '🎹 标准' : '🎹 Std';
}

function categoryShortLabel(cat: BuiltinPieceEntry['category'] | 'custom', zh: boolean): string {
  switch (cat) {
    case 'classical':
      return zh ? '古典' : 'Classic';
    case 'jay':
      return zh ? '周杰伦' : 'Jay';
    case 'beyond':
      return 'Beyond';
    case 'douyin':
      return zh ? '热曲' : 'Hits';
    case 'cpop':
      return zh ? '华语' : 'C-Pop';
    case 'anime':
      return zh ? '治愈' : 'OST';
    case 'virtuoso':
      return zh ? '炫技' : 'Pro';
    case 'custom':
      return zh ? '自导' : 'Custom';
  }
}

function customPiecesSignature(items: PianoPanelStatePayload['customPieces']): string {
  return items
    .map((c) => `${c.key}\u0001${c.title}\u0001${c.sub}\u0001${c.isMcp ? 1 : 0}`)
    .join('\u0002');
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.length);
    let chunk = '';
    for (let j = i; j < end; j++) {
      chunk += String.fromCharCode(bytes[j]);
    }
    binary += chunk;
  }
  return window.btoa(binary);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await copyPlainTextToClipboard(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picking a song / switching mode / tweaking rhythm options from this panel must NOT leave the
 * panel holding OS foreground in keyboard-driven modes (Rhythm / Free play): otherwise the pet's
 * global D/F/J/K and pet clicks stop responding until the user clicks the desktop. Hand focus back.
 */
function shouldReleaseFocusAfter(cmd: PianoPanelCommand): boolean {
  const targetMode = cmd.type === 'set-mode' ? cmd.mode : state.mode;
  if (targetMode !== 'rhythm' && targetMode !== 'free') return false;
  return cmd.type === 'select-piece' || cmd.type === 'set-mode' || cmd.type.startsWith('rhythm-');
}

function emitCmd(cmd: PianoPanelCommand): void {
  if (!isTauriRuntime) return;
  void emit(PIANO_PANEL_CMD_EVENT, cmd).catch(() => {});
  if (shouldReleaseFocusAfter(cmd)) {
    // Let the click finish (button :active / row highlight) before releasing foreground.
    window.setTimeout(() => {
      const ae = document.activeElement;
      if (ae instanceof HTMLInputElement || ae instanceof HTMLTextAreaElement) return;
      if (ae instanceof HTMLElement) ae.blur();
      void invoke('release_piano_menu_focus').catch(() => {});
    }, 60);
  }
}

function closePanel(): void {
  emitCmd({ type: 'close' });
  if (isTauriRuntime) {
    void invoke('close_piano_menu').catch(() => {});
  }
}

function setLocalHint(text: string, isErr: boolean): void {
  localHintText = text;
  localHintIsErr = isErr;
  renderHint();
}

function dismissAiGuide(): void {
  if (aiGuideDismissed) return;
  aiGuideDismissed = true;
  saveAiGuideDismissed();
  syncAiGuideBubble();
}

function positionAiGuideBubble(): void {
  if (!aiGuideEl || !shellEl || aiGuideEl.classList.contains('hidden')) return;
  const shellRect = shellEl.getBoundingClientRect();
  const tabRect = navAiEl.getBoundingClientRect();
  if (shellRect.width < 40 || tabRect.width < 10) return;

  const targetCx = tabRect.left + tabRect.width * 0.5 - shellRect.left;
  const topPx = Math.round(tabRect.bottom - shellRect.top + 10);
  aiGuideEl.style.top = `${topPx}px`;
  aiGuideEl.style.right = 'auto';

  const bubbleW = aiGuideEl.offsetWidth || 248;
  const pad = 10;
  const leftPx = Math.max(pad, Math.min(shellRect.width - bubbleW - pad, Math.round(targetCx - bubbleW * 0.5)));
  aiGuideEl.style.left = `${leftPx}px`;

  if (aiGuideArrowEl) {
    const arrowX = Math.max(16, Math.min(bubbleW - 18, Math.round(targetCx - leftPx)));
    aiGuideArrowEl.style.left = `${arrowX}px`;
  }
}

function syncAiGuideBubble(): void {
  if (!aiGuideEl) return;
  const show = !aiGuideDismissed && activeMainTab === 'songs';
  const zh = isZh();
  if (aiGuideMainEl) {
    aiGuideMainEl.textContent = zh
      ? '✨ 点击这里复制提示词让AI导入你想要的钢琴曲'
      : '✨ Click here to copy the prompt & let AI import songs';
  }
  if (aiGuideCloseEl) {
    aiGuideCloseEl.title = zh ? '知道了' : 'Got it';
    aiGuideCloseEl.setAttribute('aria-label', zh ? '关闭提示' : 'Dismiss tip');
  }
  aiGuideEl.classList.toggle('hidden', !show);
  navAiEl.classList.toggle('guide-pulse', show);
  if (show) {
    requestAnimationFrame(() => positionAiGuideBubble());
  }
}

function setMainTab(next: MainPanelTab): void {
  activeMainTab = next;
  if (next === 'ai') {
    dismissAiGuide();
  }
  if (next === 'history') {
    void loadHistory();
  }
  if (next !== 'songs' && isEditMode) {
    isEditMode = false;
    renderHeader();
    renderPieceGrid(false);
  }
  renderNavTabs();
}

function renderHint(): void {
  const text = localHintText || state.importHint;
  const isErr = localHintText ? localHintIsErr : state.importHintIsErr;
  if (!text) {
    hintEl.classList.add('hidden');
    hintEl.classList.remove('is-err');
    hintEl.textContent = '';
    return;
  }
  hintEl.classList.remove('hidden');
  hintEl.classList.toggle('is-err', isErr);
  hintEl.textContent = text;
}

function renderNavTabs(): void {
  const zh = isZh();
  navSongsEl.textContent = zh ? '🎵 曲库' : '🎵 Songs';
  navAiEl.textContent = zh ? '✨ AI教歌' : '✨ AI';
  navStageEl.textContent = zh ? '⚙️ 舞台' : '⚙️ Stage';
  navHistoryEl.textContent = zh ? '🏆 战绩' : '🏆 Records';

  const setActive = (el: HTMLButtonElement, active: boolean) => {
    el.classList.toggle('active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
  };
  setActive(navSongsEl, activeMainTab === 'songs');
  setActive(navAiEl, activeMainTab === 'ai');
  setActive(navStageEl, activeMainTab === 'stage');
  setActive(navHistoryEl, activeMainTab === 'history');

  viewSongsEl.classList.toggle('hidden', activeMainTab !== 'songs');
  viewAiEl.classList.toggle('hidden', activeMainTab !== 'ai');
  viewStageEl.classList.toggle('hidden', activeMainTab !== 'stage');
  viewHistoryEl.classList.toggle('hidden', activeMainTab !== 'history');
  syncAiGuideBubble();
}

// ---------------------------------------------------------------------------
// 🏆 历史战绩 (Rhythm play history — text stats only, no images stored)
// ---------------------------------------------------------------------------
let historyRecords: PianoHistoryRecord[] = [];
let historyFilter: HistoryFilter = 'all';
let historyClearConfirmUntil = 0;
let historyLoadSeq = 0;

const GRADE_RANK: Record<string, number> = { 'S+': 5, S: 4, A: 3, B: 2, C: 1 };

async function loadHistory(): Promise<void> {
  const seq = ++historyLoadSeq;
  const list = await listPianoHistory();
  if (seq !== historyLoadSeq) return;
  historyRecords = list;
  renderHistory();
}

function historyChipText(r: PianoHistoryRecord, zh: boolean): string {
  const lanes = r.laneCount === 2 ? (zh ? '2K卷轴' : '2K') : `${r.laneCount}K`;
  const diff = shortDifficultyChip((r.difficulty as RhythmDifficulty) || 'easy', zh).replace(/^\S+\s/, '');
  const clip = r.isClipped ? (zh ? '精华' : 'Short') : zh ? '完整' : 'Full';
  const fc = r.fullCombo ? ' · ✨FC' : '';
  const unfinished =
    r.finished === false ? (zh ? ` · ⏸未完成 ${Math.round(r.progress * 100)}%` : ` · ⏸${Math.round(r.progress * 100)}%`) : '';
  return `${lanes} · ${diff} · ${clip} · ${Math.round(r.score).toLocaleString()}${zh ? '分' : ''}${fc}${unfinished}`;
}

function renderHistory(): void {
  const zh = isZh();
  const all = historyRecords;

  // Summary strip
  const plays = all.length;
  const bestGrade = all.reduce<string>((g, r) => ((GRADE_RANK[r.grade] ?? 0) > (GRADE_RANK[g] ?? 0) ? r.grade : g), '—');
  const avgAcc = plays ? all.reduce((s, r) => s + r.accuracy, 0) / plays : 0;
  const fcCount = all.filter((r) => r.fullCombo).length;
  const stats: Array<[string, string]> = [
    [String(plays), zh ? '总局数' : 'Plays'],
    [bestGrade, zh ? '最高评级' : 'Top Grade'],
    [plays ? `${avgAcc.toFixed(1)}%` : '—', zh ? '平均准度' : 'Avg Acc'],
    [String(fcCount), zh ? '全连 FC' : 'Full Combo'],
  ];
  histSummaryEl.innerHTML = '';
  for (const [val, lbl] of stats) {
    const cell = document.createElement('div');
    cell.className = 'kc-pm-hist-stat';
    const b = document.createElement('b');
    b.textContent = val;
    const s = document.createElement('span');
    s.textContent = lbl;
    cell.append(b, s);
    histSummaryEl.appendChild(cell);
  }

  // Filters
  const filters: Array<[HistoryFilter, string]> = [
    ['all', zh ? '全部' : 'All'],
    ['current', zh ? '当前曲目' : 'This Song'],
    ['best', zh ? '🏆 个人最佳' : '🏆 Bests'],
  ];
  histFiltersEl.innerHTML = '';
  for (const [id, label] of filters) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'kc-pm-cat-pill' + (historyFilter === id ? ' active' : '');
    pill.textContent = label;
    pill.addEventListener('click', () => {
      historyFilter = id;
      renderHistory();
    });
    histFiltersEl.appendChild(pill);
  }

  const confirming = Date.now() < historyClearConfirmUntil;
  histClearEl.textContent = confirming ? (zh ? '确认清空？' : 'Confirm?') : zh ? '清空' : 'Clear';
  histClearEl.classList.toggle('confirm', confirming);
  histClearEl.disabled = plays === 0;

  // List
  const shown = all.filter((r) =>
    historyFilter === 'current' ? r.pieceKey === state.pieceKey : historyFilter === 'best' ? r.isBest : true,
  );
  histListEl.innerHTML = '';
  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'kc-pm-empty';
    empty.textContent = plays
      ? zh
        ? '这个筛选下还没有战绩'
        : 'No records for this filter'
      : zh
        ? '还没有战绩～切到「🎮 音游」开始打就会自动记录，没打完也会记（只存成绩，不存图片）'
        : 'No records yet — play in 🎮 Rhythm mode; unfinished runs count too (stats only, no images)';
    histListEl.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const r of shown) {
    const row = document.createElement('div');
    row.className = 'kc-pm-piece-item kc-pm-hist-item';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.title = zh ? '查看战绩卡 / 生成战绩图' : 'Open result card / poster';

    const grade = document.createElement('span');
    grade.className = `kc-pm-hist-grade g-${r.grade.replace('+', 'plus').toLowerCase()}`;
    grade.textContent = r.grade || '—';

    const info = document.createElement('div');
    info.className = 'kc-pm-track-info';
    const name = document.createElement('div');
    name.className = 'kc-pm-piece-name';
    name.textContent = r.pieceTitle || r.pieceKey;
    if (r.isBest) {
      const best = document.createElement('span');
      best.className = 'kc-pm-hist-best';
      best.textContent = zh ? '🏆 最佳' : '🏆 Best';
      name.appendChild(best);
    }
    const sub = document.createElement('div');
    sub.className = 'kc-pm-piece-sub';
    sub.textContent = historyChipText(r, zh);
    info.append(name, sub);

    const right = document.createElement('div');
    right.className = 'kc-pm-hist-right';
    const acc = document.createElement('span');
    acc.className = 'kc-pm-hist-acc';
    acc.textContent = `${r.accuracy.toFixed(1)}%`;
    const time = document.createElement('span');
    time.className = 'kc-pm-hist-time';
    time.textContent = formatHistoryTime(r.playedAt, zh);
    right.append(acc, time);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'kc-pm-hist-del';
    del.textContent = '✕';
    del.title = zh ? '删除这条战绩' : 'Delete this record';
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      historyRecords = historyRecords.filter((x) => x.id !== r.id);
      renderHistory();
      void deletePianoHistory(r.id).then(() => loadHistory());
    });

    const open = () => emitCmd({ type: 'open-history', record: r });
    row.addEventListener('click', open);
    row.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        open();
      }
    });
    row.append(grade, info, right, del);
    frag.appendChild(row);
  }
  histListEl.appendChild(frag);
}

function renderHeader(): void {
  const zh = isZh();
  const totalCount = catalog.length + state.customPieces.length;
  const stageTag = state.stageKind === '2d' ? '2D' : '3D';
  titleEl.textContent = zh ? `🎹 ${stageTag}钢琴厅` : `🎹 ${stageTag} Piano`;
  countBadgeEl.textContent = zh ? `${totalCount}首` : String(totalCount);

  orderBtnEl.textContent =
    state.playOrder === 'shuffle'
      ? zh ? '🔀 随机' : '🔀 Shuf'
      : state.playOrder === 'list'
        ? zh ? '🔁 列表' : '🔁 List'
        : zh ? '🔂 单曲' : '🔂 One';
  orderBtnEl.title = zh
    ? '切换播放顺序：随机 / 列表循环 / 单曲循环'
    : 'Cycle play order: Shuffle / List / Single';

  const hasCustom = state.customPieces.length > 0;
  if (!hasCustom && isEditMode) {
    isEditMode = false;
  }
  editBtnEl.classList.toggle('hidden', !hasCustom);
  editBtnEl.classList.toggle('active', isEditMode);
  editBtnEl.textContent = isEditMode
    ? zh ? '完成' : 'Done'
    : zh ? '编辑' : 'Edit';
  editBtnEl.title = isEditMode
    ? zh ? '退出编辑模式' : 'Exit edit mode'
    : zh ? '编辑并删除自导 / AI 推送的歌曲' : 'Manage & delete custom / AI songs';

  closeBtnEl.title = zh ? '关闭面板 (Esc)' : 'Close Panel (Esc)';
  renderNavTabs();
}

function triggerCopiedPromptState(kind: Exclude<CopiedPromptKind, null>): void {
  copiedPromptKind = kind;
  if (copiedResetTimer !== null) {
    window.clearTimeout(copiedResetTimer);
  }
  copiedResetTimer = window.setTimeout(() => {
    copiedResetTimer = null;
    copiedPromptKind = null;
    renderAiDrawer();
  }, 2400);
  renderAiDrawer();
}

function renderAiDrawer(): void {
  const zh = isZh();
  const isAiTab = aiImportTab === 'ai';
  aiTabAiEl.textContent = zh ? '✨ AI 教歌 / MCP' : '✨ AI Teach';
  aiTabAiEl.classList.toggle('active', isAiTab);
  aiTabAiEl.setAttribute('aria-selected', isAiTab ? 'true' : 'false');

  aiTabFileEl.textContent = zh ? '📁 本地文件' : '📁 Local File';
  aiTabFileEl.classList.toggle('active', !isAiTab);
  aiTabFileEl.setAttribute('aria-selected', !isAiTab ? 'true' : 'false');

  aiPaneAiEl.classList.toggle('hidden', !isAiTab);
  aiPaneFileEl.classList.toggle('hidden', isAiTab);

  step1LabelEl.textContent = zh ? '复制提示词发给 AI' : 'Copy prompt for AI';
  step1MetaEl.textContent = zh ? '点击即复制' : 'Click to copy';

  const promptCopied = copiedPromptKind === 'prompt';
  btnPromptEl.classList.toggle('copied', promptCopied);
  promptNameEl.textContent = zh ? '✨ 网页AI写谱' : '✨ Chat AI';
  promptBadgeEl.innerHTML = promptCopied
    ? `${CHECK_ICON_SVG}<span>${zh ? '已复制' : 'Copied'}</span>`
    : `${COPY_ICON_SVG}<span>${zh ? '复制' : 'Copy'}</span>`;
  promptSubEl.textContent = promptCopied
    ? zh ? '发给 AI 后把回复粘回下框' : 'Send to AI, then paste below'
    : zh ? '豆包/DeepSeek · 粘回下框' : 'ChatGPT/DS · Paste below';

  const mcpCopied = copiedPromptKind === 'mcp';
  btnMcpEl.classList.toggle('copied', mcpCopied);
  mcpNameEl.textContent = zh ? '🤖 MCP 直推' : '🤖 MCP Push';
  mcpBadgeEl.innerHTML = mcpCopied
    ? `${CHECK_ICON_SVG}<span>${zh ? '已复制' : 'Copied'}</span>`
    : `${COPY_ICON_SVG}<span>${zh ? '复制' : 'Copy'}</span>`;
  mcpSubEl.textContent = mcpCopied
    ? zh ? '发给 Agent 即可后台直推开弹' : 'Send to Agent to auto-play'
    : zh ? 'Cursor/Claude · 免粘贴' : 'Cursor/Claude · Auto-push';

  step2LabelEl.textContent = zh ? '粘贴 AI 回复的乐谱' : 'Paste AI score reply';
  step2MetaEl.textContent = zh ? 'MCP 直推可跳过' : 'Skip if MCP';

  aiTextareaEl.classList.toggle('nudge', promptCopied);
  const nextPlaceholder = zh
    ? '把 AI 生成的 JSON 乐谱（或整段回复）粘贴到这里…'
    : 'Paste AI-generated kurocat-piano-v2 JSON here…';
  if (aiTextareaEl.placeholder !== nextPlaceholder) {
    aiTextareaEl.placeholder = nextPlaceholder;
  }

  aiSubmitEl.textContent = zh ? '🎹 导入并立即演奏' : '🎹 Import & Play Now';

  fileTitleEl.textContent = zh
    ? '点击选择或拖入 .mid / .json 乐谱'
    : 'Click or drop a .mid / .json score';
  fileSubEl.textContent = zh
    ? '支持标准 MIDI 与 KuroCat JSON · 仅本地离线解析'
    : 'Standard MIDI (.mid/.midi) or KuroCat JSON · Offline';
}

function renderModeRow(): void {
  const zh = isZh();
  cardModeTitleEl.textContent = zh ? '演奏模式' : 'Play Mode';
  cardRhythmTitleEl.textContent = zh ? '音游设置' : 'Rhythm Game';
  cardStageTitleEl.textContent = zh ? '舞台与外观' : 'Stage & Look';
  cardVolTitleEl.textContent = zh ? '钢琴音量' : 'Piano Volume';

  const modeMeta: Record<PianoPlayMode, { label: string; tip: string }> = {
    listen: {
      label: zh ? '🎧 纯听歌' : '🎧 Solo',
      tip: zh
        ? '猫咪自己独奏，你正常打字办公完全不触发琴声（推荐日常挂机）'
        : 'Cat plays solo; your typing is completely ignored while working',
    },
    seamless: {
      label: zh ? '⌨️ 打字' : '⌨️ Type',
      tip: zh
        ? '你每敲一个键，猫咪顺着曲谱弹下一个音符，盲打也能弹出名曲'
        : 'Every keystroke advances the melody seamlessly',
    },
    duet: {
      label: zh ? '🎵 联弹' : '🎵 Duet',
      tip: zh
        ? '小猫自动弹主旋律，你打字时实时叠入柔和和声伴奏'
        : 'Cat plays melody while your typing layers live harmonies',
    },
    rhythm: {
      label: zh ? '🎮 音游' : '🎮 Game',
      tip: zh
        ? '桌面 4K / 2K 卷轴 / 6K 节奏下落音游，结束后可保存战绩图到桌面'
        : 'Desktop 4K / 2K / 6K rhythm game with exportable result poster',
    },
    free: {
      label: zh ? '🎹 自由' : '🎹 Free',
      tip: zh
        ? "关闭自动伴奏，中排一字排开直弹主旋律（A..L..;..' / 上排黑键 WE·TYU·OP / 下排低音 Z-M）或鼠标点按"
        : "Free-play on screen keys or Home Row (A..L..;..' / Low Z-M)",
    },
  };

  for (const btn of modeBtns) {
    const m = btn.dataset.mode as PianoPlayMode;
    const meta = modeMeta[m];
    if (!meta) continue;
    btn.textContent = meta.label;
    btn.title = meta.tip;
    const active = state.mode === m;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }

  modeDescEl.textContent = modeMeta[state.mode]?.tip ?? '';
}

function renderRhythmRow(): void {
  const r = state.rhythm;
  const show = state.mode === 'rhythm' && r !== null;
  rhythmCardEl.classList.toggle('hidden', !show);
  if (!show || !r) return;

  const zh = isZh();
  const laneMeta: Record<RhythmLaneCount, { label: string; tip: string }> = {
    4: { label: '4K', tip: zh ? '4K 星河瀑布（推荐）' : '4K Starlight Waterfall' },
    2: { label: zh ? '2K卷轴' : '2K', tip: zh ? '2K 横向五线谱卷轴' : '2K Staff Scroll' },
    6: { label: '6K', tip: zh ? '6K 进阶挑战 (SDF JKL)' : '6K Expert (SDF JKL)' },
  };

  for (const btn of laneBtns) {
    const lanes = Number(btn.dataset.lanes) as RhythmLaneCount;
    const meta = laneMeta[lanes];
    if (!meta) continue;
    btn.textContent = meta.label;
    btn.title = meta.tip;
    btn.classList.toggle('active', r.lanes === lanes);
  }

  if (r.lanes === 6) {
    rhythmKeymapBtnEl.classList.add('hidden');
  } else {
    rhythmKeymapBtnEl.classList.remove('hidden');
    rhythmKeymapBtnEl.textContent = zh
      ? getKeymapLabel(r.keymap)
      : shortKeymapChip(r.keymap);
    rhythmKeymapBtnEl.title = zh
      ? `切换键位：${getKeymapLabel(r.keymap)}（循环 DFJK / QWER / WASD）`
      : `Switch keymap (${getKeymapLabel(r.keymap)})`;
  }

  rhythmDiffBtnEl.textContent = zh
    ? getDifficultyLabel(r.difficulty)
    : shortDifficultyChip(r.difficulty, false);
  rhythmDiffBtnEl.title = zh
    ? `切换难度：${getDifficultyLabel(r.difficulty)}`
    : `Difficulty: ${getDifficultyLabel(r.difficulty)}`;

  const curDurStr = formatDurationMMSS(r.durationSec);
  const fullDurStr = formatDurationMMSS(r.fullDurationSec);
  rhythmClipBtnEl.classList.toggle('active', r.clipMode === 'full');
  rhythmClipBtnEl.textContent =
    r.clipMode === 'highlight'
      ? zh ? '⏱ 精华版' : '⏱ Highlight'
      : zh ? '🎼 完整版' : '🎼 Full';
  rhythmClipBtnEl.title =
    r.clipMode === 'highlight'
      ? zh
        ? `当前「精华版 ${curDurStr}」· 点击切完整版 ${fullDurStr}`
        : `Highlight (${curDurStr}) · Click for Full (${fullDurStr})`
      : zh
        ? `当前「完整版 ${fullDurStr}」· 点击切精华版`
        : `Full (${fullDurStr}) · Click for Highlight`;

  rhythmAssistBtnEl.classList.toggle('active', r.assistOn);
  rhythmAssistBtnEl.textContent = zh ? '🛡️ 护航' : '🛡️ Assist';
}

function renderStageRow(): void {
  const zh = isZh();
  const is3d = state.stageKind === '3d';

  camBtnEl.classList.toggle('hidden', !is3d);
  orbitBtnEl.classList.toggle('hidden', !is3d);
  if (is3d) {
    let camLabel: string;
    if (state.camera === 'front') {
      camLabel = zh ? '🎥 正面视角' : '🎥 Front';
    } else if (state.camera === 'back') {
      camLabel = zh ? '🎥 俯视视角' : '🎥 Top';
    } else if (
      state.camera === 'rhythm' ||
      state.camera === 'rhythm-scroll' ||
      state.camera === 'rhythm-mobile'
    ) {
      camLabel = zh ? '🎥 音游视角' : '🎥 Rhythm';
    } else {
      camLabel = zh ? '🎥 音乐厅视角' : '🎥 Hall';
    }
    camBtnEl.textContent = camLabel;

    orbitBtnEl.textContent = state.freeOrbit
      ? zh ? '🔄 自由转角 · 开' : '🔄 Orbit On'
      : zh ? '🔄 自由转角 · 关' : '🔄 Orbit Off';
    orbitBtnEl.classList.toggle('active', state.freeOrbit);
    orbitBtnEl.title = zh
      ? '关闭时左键拖猫移动窗口；开启后左键拖动可自由旋转 3D 视角'
      : 'Off: drag moves window; On: drag orbits 3D camera';
  }

  const hideAttire = state.breedId === 'dafeiyu';
  attireBtnEl.classList.toggle('hidden', hideAttire);
  if (!hideAttire) {
    attireBtnEl.textContent =
      state.attire === 'white-tux'
        ? zh ? '🤍 象牙白礼服' : '🤍 White Tux'
        : state.attire === 'chopin-cravat'
          ? zh ? '🎀 肖邦领巾' : '🎀 Cravat'
          : state.attire === 'none'
            ? zh ? '🐾 素身原猫' : '🐾 Plain'
            : zh ? '🎩 典雅燕尾服' : '🎩 White Tie';
  }

  finishBtnEl.textContent =
    state.finish === 'walnut'
      ? zh ? '🤎 胡桃木琴身' : '🤎 Walnut'
      : zh ? '🖤 乌木漆琴身' : '🖤 Ebony';

  volWrapEl.title = zh ? '钢琴音色音量' : 'Piano Volume';

  const pct = Math.max(10, Math.min(140, Math.round(state.pianoVol * 100)));
  if (
    !isVolDragging &&
    document.activeElement !== volSliderEl &&
    document.activeElement !== footVolSliderEl
  ) {
    volSliderEl.value = String(pct);
    footVolSliderEl.value = String(pct);
    volPctEl.textContent = `${pct}%`;
  }
}

function renderFooter(): void {
  const zh = isZh();
  const custom = state.customPieces.find((c) => c.key === state.pieceKey);
  const builtin = catalog.find((e) => e.id === state.pieceKey);
  nowTitleEl.textContent = custom?.title || builtin?.title || '—';
  nowBtnEl.title = zh
    ? `正在演奏：${nowTitleEl.textContent}（点击定位到曲库列表）`
    : `Now playing: ${nowTitleEl.textContent} (click to locate)`;

  const isListen = state.mode === 'listen';
  const isRhythm = state.mode === 'rhythm';
  const isTyping = !isListen && !isRhythm;
  footModeBtnEl.classList.toggle('is-typing', isTyping);
  footModeBtnEl.classList.toggle('is-rhythm', isRhythm);
  if (isListen) {
    footModeBtnEl.textContent = zh ? '🎧 听歌' : '🎧 Solo';
    footModeBtnEl.title = zh ? '纯听歌模式 · 点此切换打字成曲' : 'Listen mode · Click for Type mode';
  } else if (isRhythm) {
    footModeBtnEl.textContent = zh ? '🎮 音游' : '🎮 Game';
    footModeBtnEl.title = zh ? '音游进行中 · 点此切回纯听歌' : 'Rhythm active · Click for Listen';
  } else if (state.mode === 'duet') {
    footModeBtnEl.textContent = zh ? '🎵 联弹' : '🎵 Duet';
    footModeBtnEl.title = zh ? '独奏联弹 · 点此切回纯听歌' : 'Duet · Click for Listen';
  } else if (state.mode === 'free') {
    footModeBtnEl.textContent = zh ? '🎹 自由' : '🎹 Free';
    footModeBtnEl.title = zh ? '自由弹 · 点此切回纯听歌' : 'Free · Click for Listen';
  } else {
    footModeBtnEl.textContent = zh ? '⌨️ 打字' : '⌨️ Type';
    footModeBtnEl.title = zh ? '打字成曲 · 点此切回纯听歌' : 'Type-to-play · Click for Listen';
  }
}

function renderCategories(): void {
  const zh = isZh();
  const customCount = state.customPieces.length;
  if (activeCategory === 'custom' && customCount === 0) {
    activeCategory = 'all';
  }

  const sig = `${zh ? 1 : 0}|${activeCategory}|${customCount}`;
  if (sig === lastCatRenderSig) return;
  lastCatRenderSig = sig;

  const cats: Array<{ id: CatalogCategoryFilter; label: string }> = [
    { id: 'all', label: zh ? '全部' : 'All' },
    { id: 'classical', label: zh ? '古典' : 'Classic' },
    { id: 'jay', label: zh ? '周杰伦' : 'Jay' },
    { id: 'beyond', label: 'Beyond' },
    { id: 'douyin', label: zh ? '热曲' : 'Hits' },
    { id: 'cpop', label: zh ? '华语' : 'C-Pop' },
    { id: 'anime', label: zh ? '治愈' : 'OST' },
    { id: 'virtuoso', label: zh ? '炫技' : 'Virtuoso' },
  ];
  if (customCount > 0) {
    cats.push({
      id: 'custom',
      label: zh ? `自导(${customCount})` : `Custom(${customCount})`,
    });
  }

  catRowEl.innerHTML = '';
  for (const c of cats) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'kc-pm-cat-pill' + (activeCategory === c.id ? ' active' : '');
    btn.textContent = c.label;
    btn.addEventListener('click', () => {
      if (activeCategory === c.id) return;
      activeCategory = c.id;
      renderCategories();
      renderPieceGrid(true);
    });
    catRowEl.appendChild(btn);
  }
}

function syncSearchPlaceholder(): void {
  const zh = isZh();
  const totalCount = catalog.length + state.customPieces.length;
  const nextPh = zh
    ? `搜索 ${totalCount} 首曲名 / 作曲家…`
    : `Search ${totalCount} pieces or composers…`;
  if (searchInputEl.placeholder !== nextPh) {
    searchInputEl.placeholder = nextPh;
  }
  searchClearEl.classList.toggle('hidden', searchQuery.length === 0);
}

function syncSelectedPieceHighlight(): void {
  const items = gridEl.querySelectorAll<HTMLElement>('.kc-pm-piece-item');
  let idx = 0;
  for (const row of items) {
    idx += 1;
    const isSel = row.dataset.key === state.pieceKey;
    row.classList.toggle('selected', isSel);
    const idxEl = row.querySelector<HTMLSpanElement>('.kc-pm-track-idx');
    if (idxEl) {
      if (isSel) {
        if (!idxEl.querySelector('.kc-pm-eq')) idxEl.innerHTML = EQ_HTML;
      } else {
        idxEl.textContent = idx < 10 ? `0${idx}` : String(idx);
      }
    }
  }
}

function scrollSelectedTrackIntoView(smooth = true): void {
  const sel = gridEl.querySelector<HTMLElement>('.kc-pm-piece-item.selected');
  if (sel) {
    sel.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
  }
}

function renderPieceGrid(resetScroll = false): void {
  const zh = isZh();
  const q = searchQuery.trim().toLowerCase();
  const customSig = customPiecesSignature(state.customPieces);
  const gridSig = `${zh ? 1 : 0}|${activeCategory}|${isEditMode ? 1 : 0}|${q}|${customSig}`;

  if (gridSig === lastGridRenderSig) {
    syncSelectedPieceHighlight();
    return;
  }

  const prevScrollTop = resetScroll ? 0 : gridEl.scrollTop;
  lastGridRenderSig = gridSig;

  const items: Array<{
    key: string;
    title: string;
    sub: string;
    cat: BuiltinPieceEntry['category'] | 'custom';
    isCustom?: boolean;
    isMcp?: boolean;
  }> = [];

  if (activeCategory === 'all' || activeCategory === 'custom') {
    for (const c of state.customPieces) {
      items.push({
        key: c.key,
        title: c.title,
        sub: c.sub || 'MIDI',
        cat: 'custom',
        isCustom: true,
        isMcp: Boolean(c.isMcp),
      });
    }
  }
  if (activeCategory !== 'custom') {
    for (const e of catalog) {
      if (activeCategory !== 'all' && e.category !== activeCategory) continue;
      items.push({ key: e.id, title: e.title, sub: e.composer, cat: e.category });
    }
  }

  const filtered = q
    ? items.filter(
        (it) =>
          it.title.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q),
      )
    : items;

  gridEl.innerHTML = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'kc-pm-empty';
    empty.textContent = zh ? '未找到匹配曲目，试试其他关键词' : 'No matching pieces';
    gridEl.appendChild(empty);
    return;
  }

  const showCatTag = activeCategory === 'all';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < filtered.length; i++) {
    const it = filtered[i];
    const isSel = state.pieceKey === it.key;
    const row = document.createElement('div');
    row.className = 'kc-pm-piece-item' + (isSel ? ' selected' : '');
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.dataset.key = it.key;
    row.title = `${it.title} · ${it.sub}`;

    const idxEl = document.createElement('span');
    idxEl.className = 'kc-pm-track-idx';
    if (isSel) {
      idxEl.innerHTML = EQ_HTML;
    } else {
      const n = i + 1;
      idxEl.textContent = n < 10 ? `0${n}` : String(n);
    }

    const infoEl = document.createElement('span');
    infoEl.className = 'kc-pm-track-info';

    const nameEl = document.createElement('span');
    nameEl.className = 'kc-pm-piece-name';
    nameEl.textContent =
      (it.isMcp ? '🤖 ' : it.isCustom ? '🎼 ' : '') + it.title;

    const subEl = document.createElement('span');
    subEl.className = 'kc-pm-piece-sub';
    subEl.textContent = it.sub;

    infoEl.append(nameEl, subEl);
    row.append(idxEl, infoEl);

    if (isEditMode && it.isCustom) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'kc-pm-del-btn';
      delBtn.textContent = zh ? '删除' : 'Del';
      delBtn.title = zh ? `删除《${it.title}》` : `Delete "${it.title}"`;
      delBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state = {
          ...state,
          customPieces: state.customPieces.filter((c) => c.key !== it.key),
        };
        if (state.customPieces.length === 0) {
          isEditMode = false;
          if (activeCategory === 'custom') activeCategory = 'all';
        }
        renderHeader();
        renderCategories();
        syncSearchPlaceholder();
        renderPieceGrid(false);
        emitCmd({ type: 'delete-custom-piece', key: it.key });
      });
      row.appendChild(delBtn);
    } else if (showCatTag) {
      const catTag = document.createElement('span');
      catTag.className = 'kc-pm-track-cat';
      catTag.textContent = categoryShortLabel(it.cat, zh);
      row.appendChild(catTag);
    }

    const selectRow = () => {
      state = { ...state, pieceKey: it.key };
      syncSelectedPieceHighlight();
      renderFooter();
      emitCmd({ type: 'select-piece', key: it.key });
    };
    row.addEventListener('click', selectRow);
    row.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        selectRow();
      }
    });
    frag.appendChild(row);
  }
  gridEl.appendChild(frag);
  gridEl.scrollTop = prevScrollTop;

  if (!hasAutoScrolledInitialTrack && hasReceivedState && !resetScroll) {
    hasAutoScrolledInitialTrack = true;
    requestAnimationFrame(() => scrollSelectedTrackIntoView(false));
  }
}

function renderAll(): void {
  renderHeader();
  renderHint();
  renderAiDrawer();
  renderModeRow();
  renderRhythmRow();
  renderStageRow();
  renderCategories();
  syncSearchPlaceholder();
  renderPieceGrid(false);
  renderFooter();
  if (activeMainTab === 'history') renderHistory();
}

function applyIncomingState(payload: PianoPanelStatePayload): void {
  hasReceivedState = true;
  const nextCustomSig = customPiecesSignature(payload.customPieces || []);
  const remoteHintChanged =
    payload.importHint !== lastRemoteHintText ||
    payload.importHintIsErr !== lastRemoteHintIsErr;

  if (remoteHintChanged && payload.importHint) {
    localHintText = '';
    localHintIsErr = false;
  }
  lastRemoteHintText = payload.importHint || '';
  lastRemoteHintIsErr = Boolean(payload.importHintIsErr);

  if (pendingPasteImport) {
    const succeeded =
      !payload.importHintIsErr &&
      (nextCustomSig !== pendingPrevCustomSig ||
        payload.pieceKey !== pendingPrevPieceKey ||
        (remoteHintChanged && payload.importHint.startsWith('✓')));
    const failed = Boolean(payload.importHintIsErr);
    if (succeeded) {
      pendingPasteImport = false;
      aiTextareaEl.value = '';
      if ((payload.customPieces || []).length > 0) {
        activeCategory = 'custom';
      }
      activeMainTab = 'songs';
    } else if (failed) {
      pendingPasteImport = false;
    }
  }

  if (pendingFileImport) {
    const succeeded =
      !payload.importHintIsErr &&
      (nextCustomSig !== pendingPrevCustomSig ||
        payload.pieceKey !== pendingPrevPieceKey ||
        (remoteHintChanged && payload.importHint.startsWith('✓')));
    const failed = Boolean(payload.importHintIsErr);
    if (succeeded) {
      pendingFileImport = false;
      if ((payload.customPieces || []).length > 0) {
        activeCategory = 'custom';
      }
      activeMainTab = 'songs';
    } else if (failed) {
      pendingFileImport = false;
    }
  }

  state = {
    ...payload,
    customPieces: Array.isArray(payload.customPieces) ? payload.customPieces : [],
    importHint: payload.importHint || '',
    importHintIsErr: Boolean(payload.importHintIsErr),
  };

  renderAll();
}

function flushVolumeEmit(): void {
  if (volEmitTimer !== null) {
    window.clearTimeout(volEmitTimer);
    volEmitTimer = null;
  }
  if (pendingVolValue !== null) {
    const vol = pendingVolValue;
    pendingVolValue = null;
    emitCmd({ type: 'set-volume', volume: vol });
  }
}

function scheduleVolumeEmit(vol: number): void {
  pendingVolValue = vol;
  if (volEmitTimer !== null) return;
  volEmitTimer = window.setTimeout(() => {
    volEmitTimer = null;
    if (pendingVolValue !== null) {
      const nextVol = pendingVolValue;
      pendingVolValue = null;
      emitCmd({ type: 'set-volume', volume: nextVol });
    }
  }, 45);
}

function syncVolumeFromInput(pct: number, commit: boolean): void {
  const clampedPct = Math.max(10, Math.min(140, Math.round(pct)));
  const vol = clampedPct / 100;
  state = { ...state, pianoVol: vol };
  volSliderEl.value = String(clampedPct);
  footVolSliderEl.value = String(clampedPct);
  volPctEl.textContent = `${clampedPct}%`;
  if (commit) {
    pendingVolValue = vol;
    flushVolumeEmit();
  } else {
    scheduleVolumeEmit(vol);
  }
}

function bindEvents(): void {
  // Draggable header bar (ignore clicks on tabs/buttons)
  headEl.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, select, label')) return;
    ev.preventDefault();
    if (isTauriRuntime) {
      void getCurrentWindow().startDragging().catch(() => {});
    }
  });

  // Main 3-tab switcher
  navSongsEl.addEventListener('click', () => setMainTab('songs'));
  navAiEl.addEventListener('click', () => setMainTab('ai'));
  navStageEl.addEventListener('click', () => setMainTab('stage'));
  navHistoryEl.addEventListener('click', () => setMainTab('history'));
  histClearEl.addEventListener('click', () => {
    if (!historyRecords.length) return;
    if (Date.now() < historyClearConfirmUntil) {
      historyClearConfirmUntil = 0;
      historyRecords = [];
      renderHistory();
      void clearPianoHistory().then(() => loadHistory());
      return;
    }
    historyClearConfirmUntil = Date.now() + 3000;
    renderHistory();
    window.setTimeout(() => {
      if (activeMainTab === 'history') renderHistory();
    }, 3100);
  });

  aiGuideMainEl?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    dismissAiGuide();
    setMainTab('ai');
  });
  aiGuideCloseEl?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    dismissAiGuide();
  });
  window.addEventListener('resize', () => positionAiGuideBubble());

  closeBtnEl.addEventListener('click', () => closePanel());

  // Song tab controls
  orderBtnEl.addEventListener('click', () => {
    emitCmd({ type: 'cycle-play-order' });
  });

  editBtnEl.addEventListener('click', () => {
    if (state.customPieces.length === 0) return;
    isEditMode = !isEditMode;
    if (isEditMode) {
      activeCategory = 'custom';
      if (searchQuery) {
        searchQuery = '';
        searchInputEl.value = '';
        syncSearchPlaceholder();
      }
    }
    renderHeader();
    renderCategories();
    renderPieceGrid(true);
  });

  // Smooth horizontal wheel scroll on the single-line category strip
  catRowEl.addEventListener(
    'wheel',
    (ev) => {
      if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
        ev.preventDefault();
        catRowEl.scrollLeft += ev.deltaY;
      }
    },
    { passive: false },
  );

  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value;
    syncSearchPlaceholder();
    renderPieceGrid(true);
  });

  searchClearEl.addEventListener('click', () => {
    searchQuery = '';
    searchInputEl.value = '';
    syncSearchPlaceholder();
    renderPieceGrid(true);
    searchInputEl.focus();
  });

  // Bottom footer controls: locate now-playing + quick mode switch
  nowBtnEl.addEventListener('click', () => {
    if (activeMainTab !== 'songs') {
      setMainTab('songs');
    }
    if (searchQuery) {
      searchQuery = '';
      searchInputEl.value = '';
      syncSearchPlaceholder();
    }
    if (activeCategory !== 'all') {
      activeCategory = 'all';
      renderCategories();
    }
    renderPieceGrid(false);
    requestAnimationFrame(() => scrollSelectedTrackIntoView(true));
  });

  footModeBtnEl.addEventListener('click', () => {
    const nextMode: PianoPlayMode = state.mode === 'listen' ? 'seamless' : 'listen';
    state = { ...state, mode: nextMode };
    renderModeRow();
    renderRhythmRow();
    renderFooter();
    emitCmd({ type: 'set-mode', mode: nextMode });
  });

  // AI Teach / Import Tab
  aiTabAiEl.addEventListener('click', () => {
    if (aiImportTab === 'ai') return;
    aiImportTab = 'ai';
    renderAiDrawer();
  });

  aiTabFileEl.addEventListener('click', () => {
    if (aiImportTab === 'file') return;
    aiImportTab = 'file';
    renderAiDrawer();
  });

  const processLocalScoreFile = (file: File) => {
    void (async () => {
      try {
        const lower = file.name.toLowerCase();
        const isMidi = lower.endsWith('.mid') || lower.endsWith('.midi');
        let data: string;
        if (isMidi) {
          const buf = await file.arrayBuffer();
          data = arrayBufferToBase64(buf);
        } else {
          data = await file.text();
        }
        pendingFileImport = true;
        pendingPrevCustomSig = customPiecesSignature(state.customPieces);
        pendingPrevPieceKey = state.pieceKey;
        localHintText = '';
        localHintIsErr = false;
        emitCmd({
          type: 'import-file',
          name: file.name,
          kind: isMidi ? 'midi' : 'json',
          data,
        });
      } catch (err) {
        setLocalHint(
          err instanceof Error ? err.message : String(err),
          true,
        );
      }
    })();
  };

  btnFileEl.addEventListener('click', () => fileInputEl.click());
  btnFileEl.addEventListener('dragenter', (ev) => {
    ev.preventDefault();
    btnFileEl.classList.add('drag-over');
  });
  btnFileEl.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    btnFileEl.classList.add('drag-over');
  });
  btnFileEl.addEventListener('dragleave', (ev) => {
    if (ev.target === btnFileEl) btnFileEl.classList.remove('drag-over');
  });
  btnFileEl.addEventListener('drop', (ev) => {
    ev.preventDefault();
    btnFileEl.classList.remove('drag-over');
    const file = ev.dataTransfer?.files?.[0];
    if (file) processLocalScoreFile(file);
  });

  fileInputEl.addEventListener('change', () => {
    const file = fileInputEl.files?.[0];
    fileInputEl.value = '';
    if (!file) return;
    processLocalScoreFile(file);
  });

  btnMcpEl.addEventListener('click', () => {
    const zh = isZh();
    void copyTextToClipboard(AGENT_AUTOTEACH_PROMPT).then((ok) => {
      if (ok) {
        localHintText = '';
        localHintIsErr = false;
        renderHint();
        triggerCopiedPromptState('mcp');
      } else {
        setLocalHint(zh ? '复制失败，请检查剪贴板权限' : 'Clipboard copy failed', true);
      }
    });
  });

  btnPromptEl.addEventListener('click', () => {
    const zh = isZh();
    void copyTextToClipboard(AI_COMPOSER_PROMPT).then((ok) => {
      if (ok) {
        localHintText = '';
        localHintIsErr = false;
        renderHint();
        triggerCopiedPromptState('prompt');
      } else {
        setLocalHint(zh ? '复制失败，请检查剪贴板权限' : 'Clipboard copy failed', true);
      }
    });
  });

  aiSubmitEl.addEventListener('click', () => {
    const rawText = aiTextareaEl.value.trim();
    if (!rawText) {
      setLocalHint(
        isZh() ? '请先粘贴 AI 生成的 JSON 乐谱' : 'Paste AI JSON score first',
        true,
      );
      aiTextareaEl.focus();
      return;
    }
    pendingPasteImport = true;
    pendingPrevCustomSig = customPiecesSignature(state.customPieces);
    pendingPrevPieceKey = state.pieceKey;
    localHintText = '';
    localHintIsErr = false;
    emitCmd({ type: 'import-pasted-json', rawText });
  });

  // Stage & Play Mode controls
  for (const btn of modeBtns) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as PianoPlayMode;
      if (!mode) return;
      state = { ...state, mode };
      renderModeRow();
      renderRhythmRow();
      renderFooter();
      emitCmd({ type: 'set-mode', mode });
    });
  }

  for (const btn of laneBtns) {
    btn.addEventListener('click', () => {
      const lanes = Number(btn.dataset.lanes) as RhythmLaneCount;
      emitCmd({ type: 'rhythm-set-lanes', lanes });
    });
  }
  rhythmKeymapBtnEl.addEventListener('click', () => emitCmd({ type: 'rhythm-toggle-keymap' }));
  rhythmDiffBtnEl.addEventListener('click', () => emitCmd({ type: 'rhythm-cycle-difficulty' }));
  rhythmClipBtnEl.addEventListener('click', () => emitCmd({ type: 'rhythm-toggle-clip' }));
  rhythmAssistBtnEl.addEventListener('click', () => emitCmd({ type: 'rhythm-toggle-assist' }));

  camBtnEl.addEventListener('click', () => emitCmd({ type: 'cycle-camera' }));
  orbitBtnEl.addEventListener('click', () => emitCmd({ type: 'toggle-free-orbit' }));
  attireBtnEl.addEventListener('click', () => emitCmd({ type: 'cycle-attire' }));
  finishBtnEl.addEventListener('click', () => emitCmd({ type: 'toggle-finish' }));

  // Bind BOTH volume sliders (Stage tab + pinned mini-footer)
  const bindVolumeSlider = (slider: HTMLInputElement) => {
    slider.addEventListener('pointerdown', () => {
      isVolDragging = true;
    });
    slider.addEventListener('mousedown', () => {
      isVolDragging = true;
    });
    slider.addEventListener('blur', () => {
      if (!isVolDragging) return;
      isVolDragging = false;
      flushVolumeEmit();
    });
    slider.addEventListener('input', () => syncVolumeFromInput(Number(slider.value), false));
    slider.addEventListener('change', () => syncVolumeFromInput(Number(slider.value), true));
  };
  bindVolumeSlider(volSliderEl);
  bindVolumeSlider(footVolSliderEl);

  const endVolDrag = () => {
    if (!isVolDragging) return;
    isVolDragging = false;
    flushVolumeEmit();
  };
  window.addEventListener('pointerup', endVolDrag);
  window.addEventListener('mouseup', endVolDrag);

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !ev.isComposing) {
      ev.preventDefault();
      closePanel();
    }
  });

  window.addEventListener('contextmenu', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (target?.closest('input[type="search"], input[type="text"], textarea')) {
      return;
    }
    ev.preventDefault();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      hasAutoScrolledInitialTrack = false;
      syncAiGuideBubble();
      if (isTauriRuntime) {
        void emit(PIANO_PANEL_READY_EVENT).catch(() => {});
      }
    }
  });

  window.addEventListener('focus', () => {
    syncAiGuideBubble();
    if (isTauriRuntime) {
      void emit(PIANO_PANEL_READY_EVENT).catch(() => {});
    }
  });
}

async function init(): Promise<void> {
  bindEvents();
  renderAll();

  if (!isTauriRuntime) return;

  const [win7Ulw] = await Promise.all([
    invoke<boolean>('is_win7_ulw_mode').catch(() => false),
    listen<PianoPanelStatePayload>(PIANO_PANEL_STATE_EVENT, (ev) => {
      if (ev.payload && typeof ev.payload === 'object') {
        applyIncomingState(ev.payload);
      }
    }),
    listen(PIANO_PANEL_CLOSED_EVENT, () => {
      isEditMode = false;
      isVolDragging = false;
      flushVolumeEmit();
    }),
    listen(PIANO_HISTORY_CHANGED_EVENT, () => {
      if (activeMainTab === 'history') void loadHistory();
    }),
  ]);

  if (win7Ulw) {
    document.documentElement.classList.add('win7-ulw-mode');
  }

  const requestState = () => {
    if (isTauriRuntime) {
      void emit(PIANO_PANEL_READY_EVENT).catch(() => {});
    }
  };
  requestState();
  for (const delayMs of [150, 450, 950, 1800]) {
    window.setTimeout(() => {
      if (!hasReceivedState) {
        requestState();
      }
    }, delayMs);
  }
}

void init();
