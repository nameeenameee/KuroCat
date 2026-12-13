import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getActiveLocale, onLocaleChange } from './i18n';
import type { InstalledSkillMeta } from './menuInlineSkills';
import { SKILL_HUD_CHANNEL_NAME, type SkillHudBroadcastMessage } from './overheadStack';
import { CAT_PIANO_DOCK_ICON_SVG, CAT_PIANO_SKILL_ID } from './piano/catPianoSkillMeta';
import {
  isSkillPinnedToDock,
  loadCustomSkillDockSlots,
  SKILL_DOCK_CUSTOM_SLOTS_STORAGE_KEY,
  SKILL_DOCK_EVENT_PIN,
  SKILL_DOCK_MAX_SLOTS,
  SKILL_DOCK_PINNED_STORAGE_KEY,
  supportsSkillDock,
  type PersistedCustomDockSlot,
  type SkillDockPinEventPayload,
} from './skillDockPrefs';

export interface SkillDockDailySnapshot {
  date?: string;
  totalKeys: number;
  totalClicks: number;
  clockOutAt: string | null;
}

export interface SkillDockCustomChip {
  id: string;
  accent?: 'violet' | 'lime' | 'amber';
  iconSvg?: string;
  valueText: string;
  unitText?: string;
  badgeText?: string;
  tooltip?: string;
  onClick?: () => void;
}

export interface SkillDockSuppressState {
  fishing?: boolean;
  cafe?: boolean;
  piano?: boolean;
  treat?: boolean;
  tailPicker?: boolean;
  peek?: boolean;
  privacy?: boolean;
  paused?: boolean;
}

export interface SkillDockOptions {
  rootEl: HTMLElement | null;
  isTauri: () => boolean;
  onOpenCafe?: () => void;
  onOpenPiano?: () => void;
  onVisibilityChange?: (visible: boolean) => void;
}

const DAILY_STATS_SKILL_ID = 'daily-typing-report';
const CAT_CAFE_SKILL_ID = 'cat-cafe';

const ICON_DAILY_STATS_SVG =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>';

const ICON_CAFE_SVG =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"/></svg>';

function localTodayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isZhLocale(): boolean {
  return getActiveLocale().toLowerCase().startsWith('zh');
}

function formatCompactCount(n: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(n) ? n : 0));
  if (safe >= 100_000) {
    return `${(safe / 1000).toFixed(0)}k`;
  }
  return safe.toLocaleString();
}

export class SkillDockController {
  private readonly rootEl: HTMLElement | null;
  private readonly isTauriFn: () => boolean;
  private readonly onOpenCafeFn?: () => void;
  private readonly onOpenPianoFn?: () => void;
  private readonly onVisibilityChangeFn?: (visible: boolean) => void;
  private installedSkills: InstalledSkillMeta[] = [];
  private daily: SkillDockDailySnapshot = {
    date: localTodayIso(),
    totalKeys: 0,
    totalClicks: 0,
    clockOutAt: null,
  };
  private cafeTodayCups = 0;
  private customSlots: Record<string, PersistedCustomDockSlot> = {};
  private suppress: Required<SkillDockSuppressState> = {
    fishing: false,
    cafe: false,
    piano: false,
    treat: false,
    tailPicker: false,
    peek: false,
    privacy: false,
    paused: false,
  };
  private demoMode = false;
  private demoExtraChips: SkillDockCustomChip[] = [];
  private demoClickHandler: ((skillId: string) => void) | null = null;
  private lastReportedActive = false;
  private tickPulseTimer: number | null = null;
  private reconcileTimer: number | null = null;
  private unlisteners: UnlistenFn[] = [];
  private storageListener: ((ev: StorageEvent) => void) | null = null;
  private hudChannel: BroadcastChannel | null = null;
  private localeUnsub: (() => void) | null = null;
  private disposed = false;

  // Cached DOM references for fast zero-reflow keystroke counter updates
  private dailyValueEl: HTMLElement | null = null;
  private dailyChipEl: HTMLButtonElement | null = null;
  private lastRenderedSignature = '';
  private lastDomClickAt = 0;

  constructor(opts: SkillDockOptions) {
    this.rootEl = opts.rootEl;
    this.isTauriFn = opts.isTauri;
    this.onOpenCafeFn = opts.onOpenCafe;
    this.onOpenPianoFn = opts.onOpenPiano;
    this.onVisibilityChangeFn = opts.onVisibilityChange;
    this.customSlots = loadCustomSkillDockSlots();
  }

  private stopPointerListener: ((ev: Event) => void) | null = null;

  public async init(): Promise<void> {
    if (this.disposed || !this.rootEl) return;

    if (!this.stopPointerListener) {
      this.stopPointerListener = (ev: Event) => {
        ev.stopPropagation();
      };
      this.rootEl.addEventListener('mousedown', this.stopPointerListener);
      this.rootEl.addEventListener('pointerdown', this.stopPointerListener);
    }

    this.storageListener = (ev: StorageEvent) => {
      if (
        ev.key === SKILL_DOCK_PINNED_STORAGE_KEY ||
        ev.key === SKILL_DOCK_CUSTOM_SLOTS_STORAGE_KEY
      ) {
        this.customSlots = loadCustomSkillDockSlots();
        this.render(true);
      }
    };
    window.addEventListener('storage', this.storageListener);

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.hudChannel = new BroadcastChannel(SKILL_HUD_CHANNEL_NAME);
        this.hudChannel.onmessage = (ev: MessageEvent<SkillHudBroadcastMessage>) => {
          const msg = ev.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'dock-set' || msg.type === 'dock-clear') {
            this.customSlots = loadCustomSkillDockSlots();
            this.render(true);
          }
        };
      } catch {
        this.hudChannel = null;
      }
    }

    this.localeUnsub = onLocaleChange(() => this.render(true));

    if (this.isTauriFn()) {
      const registerListener = async <T>(
        eventName: string,
        handler: (ev: { payload: T }) => void,
      ): Promise<void> => {
        const un = await listen<T>(eventName, handler);
        if (this.disposed) {
          try {
            un();
          } catch {
            // ignore
          }
          return;
        }
        this.unlisteners.push(un);
      };
      try {
        await registerListener<InstalledSkillMeta[]>('kuro-skills-updated', (ev) => {
          this.installedSkills = Array.isArray(ev.payload) ? ev.payload : [];
          void this.refreshDailySnapshot();
          this.render(true);
        });
        if (this.disposed) return;
        await registerListener<SkillDockDailySnapshot>('kuro-activity-tick', (ev) => {
          if (ev.payload) {
            this.applyDailySnapshot(ev.payload);
          }
        });
        if (this.disposed) return;
        await registerListener<SkillDockPinEventPayload>(SKILL_DOCK_EVENT_PIN, () => {
          this.render(true);
        });
        if (this.disposed) return;
        await registerListener<{ todayCups?: number }>('kuro-cafe-state', (ev) => {
          const cups = Number(ev.payload?.todayCups);
          if (Number.isFinite(cups) && cups >= 0) {
            this.notifyCafeCups(cups);
          }
        });
      } catch {
        // ignore event registration errors
      }
      if (this.disposed) return;

      await this.refreshInstalledSkills();
      if (this.disposed) return;
      await this.refreshDailySnapshot();
      if (this.disposed) return;
      this.reconcileTimer = window.setInterval(() => {
        if (!this.disposed && this.hasActiveDailyStatsChip()) {
          void this.refreshDailySnapshot();
        }
      }, 15_000);
    }

    if (this.disposed) return;
    this.render(true);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.rootEl && this.stopPointerListener) {
      this.rootEl.removeEventListener('mousedown', this.stopPointerListener);
      this.rootEl.removeEventListener('pointerdown', this.stopPointerListener);
      this.stopPointerListener = null;
    }
    if (this.tickPulseTimer !== null) {
      window.clearTimeout(this.tickPulseTimer);
      this.tickPulseTimer = null;
    }
    if (this.reconcileTimer !== null) {
      window.clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.storageListener) {
      window.removeEventListener('storage', this.storageListener);
      this.storageListener = null;
    }
    if (this.hudChannel) {
      try {
        this.hudChannel.close();
      } catch {
        // ignore
      }
      this.hudChannel = null;
    }
    if (this.localeUnsub) {
      this.localeUnsub();
      this.localeUnsub = null;
    }
    for (const un of this.unlisteners) {
      try {
        un();
      } catch {
        // ignore
      }
    }
    this.unlisteners = [];
    this.syncRustHitTest(false);
  }

  public setSuppressed(patch: SkillDockSuppressState): void {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof SkillDockSuppressState>) {
      const val = Boolean(patch[key]);
      if (this.suppress[key] !== val) {
        this.suppress[key] = val;
        changed = true;
      }
    }
    if (changed) {
      this.render(false);
    }
  }

  public isSuppressed(): boolean {
    return (
      this.suppress.fishing ||
      this.suppress.cafe ||
      this.suppress.piano ||
      this.suppress.treat ||
      this.suppress.tailPicker ||
      this.suppress.peek ||
      this.suppress.privacy ||
      this.suppress.paused
    );
  }

  public notifyCafeCups(cups: number): void {
    const clean = Math.max(0, Math.floor(Number.isFinite(cups) ? cups : 0));
    if (this.cafeTodayCups !== clean) {
      this.cafeTodayCups = clean;
      if (this.hasActiveCafeChip()) {
        this.render(true);
      }
    }
  }

  public notifyInputTick(kind: 'key' | 'click'): void {
    if (this.disposed || this.suppress.privacy || this.suppress.paused) return;
    if (!this.hasActiveDailyStatsChip()) return;

    // Roll over cleanly at local midnight
    const today = localTodayIso();
    if (this.daily.date && this.daily.date !== today) {
      this.daily = {
        date: today,
        totalKeys: 0,
        totalClicks: 0,
        clockOutAt: null,
      };
    }

    if (kind === 'key') {
      this.daily.totalKeys += 1;
      this.updateDailyCounterFast(true);
    } else {
      this.daily.totalClicks += 1;
      this.updateDailyCounterFast(false);
    }
  }

  public notifyDailyFromReminder(totalKeys?: number, totalClicks?: number, clockOutAt?: string | null): void {
    if (typeof totalKeys === 'number' && Number.isFinite(totalKeys)) {
      this.daily.totalKeys = Math.max(this.daily.totalKeys, Math.floor(totalKeys));
    }
    if (typeof totalClicks === 'number' && Number.isFinite(totalClicks)) {
      this.daily.totalClicks = Math.max(this.daily.totalClicks, Math.floor(totalClicks));
    }
    if (typeof clockOutAt === 'string' && clockOutAt.trim()) {
      this.daily.clockOutAt = clockOutAt.trim();
    }
    this.render(true);
  }

  /**
   * Unfocused Windows/macOS quick-tap fallback (`kuro-native-tap`):
   * Returns true if the tap landed on a Skill Dock chip and triggered its action.
   */
  public handleNativeTap(clientX: number, clientY: number): boolean {
    if (!this.rootEl || this.rootEl.classList.contains('hidden')) return false;
    if (performance.now() - this.lastDomClickAt < 450) {
      // DOM click already handled this tap; consume the native fallback cleanly so it won't pat the cat.
      const hitRecent = document.elementFromPoint(clientX, clientY);
      return Boolean(hitRecent instanceof HTMLElement && hitRecent.closest('#skill-dock'));
    }
    const hit = document.elementFromPoint(clientX, clientY);
    if (!(hit instanceof HTMLElement)) return false;
    const chip = hit.closest('.skill-dock-chip') as HTMLButtonElement | null;
    if (!chip || !this.rootEl.contains(chip)) return false;
    const skillId = chip.dataset.skillId;
    if (!skillId) return false;
    this.openSkill(skillId);
    return true;
  }

  /**
   * Browser/Dev preview helper (only invoked in dev preview or tests).
   */
  public enableDemoPreview(opts?: {
    totalKeys?: number;
    totalClicks?: number;
    clockOutAt?: string | null;
    extraChips?: SkillDockCustomChip[];
    onClick?: (skillId: string) => void;
  }): void {
    this.demoMode = true;
    this.daily = {
      date: localTodayIso(),
      totalKeys: typeof opts?.totalKeys === 'number' ? opts.totalKeys : Math.max(this.daily.totalKeys, 2611),
      totalClicks: typeof opts?.totalClicks === 'number' ? opts.totalClicks : Math.max(this.daily.totalClicks, 989),
      clockOutAt: opts?.clockOutAt ?? null,
    };
    this.demoExtraChips = Array.isArray(opts?.extraChips) ? opts.extraChips : [];
    this.demoClickHandler = opts?.onClick ?? null;
    this.render(true);
  }

  public disableDemoPreview(): void {
    if (!this.demoMode) return;
    this.demoMode = false;
    this.demoExtraChips = [];
    this.demoClickHandler = null;
    void this.refreshDailySnapshot();
    this.render(true);
  }

  public isDemoPreviewActive(): boolean {
    return this.demoMode;
  }

  public getSnapshot(): {
    visible: boolean;
    totalKeys: number;
    totalClicks: number;
    clockOutAt: string | null;
    slotCount: number;
  } {
    const chips = this.isSuppressed() ? [] : this.buildChips();
    return {
      visible: Boolean(this.rootEl && !this.rootEl.classList.contains('hidden')),
      totalKeys: this.daily.totalKeys,
      totalClicks: this.daily.totalClicks,
      clockOutAt: this.daily.clockOutAt,
      slotCount: chips.length,
    };
  }

  private hasActiveDailyStatsChip(): boolean {
    if (this.demoMode) return true;
    const skill = this.installedSkills.find((s) => s.id === DAILY_STATS_SKILL_ID);
    return Boolean(skill && skill.enabled && supportsSkillDock(skill) && isSkillPinnedToDock(skill.id));
  }

  private hasActiveCafeChip(): boolean {
    if (this.demoMode) return false;
    const skill = this.installedSkills.find((s) => s.id === CAT_CAFE_SKILL_ID);
    return Boolean(skill && skill.enabled && supportsSkillDock(skill) && isSkillPinnedToDock(skill.id));
  }

  private hasActivePianoChip(): boolean {
    if (this.demoMode) return false;
    const skill = this.installedSkills.find((s) => s.id === CAT_PIANO_SKILL_ID);
    return Boolean(skill && skill.enabled && supportsSkillDock(skill) && isSkillPinnedToDock(skill.id));
  }

  private async refreshInstalledSkills(): Promise<void> {
    if (!this.isTauriFn()) return;
    try {
      const list = await invoke<InstalledSkillMeta[]>('skills_list');
      this.installedSkills = Array.isArray(list) ? list : [];
    } catch {
      // ignore
    }
  }

  private async refreshDailySnapshot(): Promise<void> {
    if (!this.isTauriFn() || !this.hasActiveDailyStatsChip()) return;
    try {
      const snap = await invoke<SkillDockDailySnapshot>('activity_get_day', { date: null });
      if (snap) {
        this.applyDailySnapshot(snap);
      }
    } catch {
      // ignore
    }
  }

  private applyDailySnapshot(snap: SkillDockDailySnapshot): void {
    const prevClockOut = this.daily.clockOutAt;
    const nextDate = typeof snap.date === 'string' && snap.date ? snap.date : localTodayIso();
    const nextKeys = Math.max(0, Math.floor(Number(snap.totalKeys) || 0));
    const nextClicks = Math.max(0, Math.floor(Number(snap.totalClicks) || 0));
    const nextClockOut = typeof snap.clockOutAt === 'string' && snap.clockOutAt.trim() ? snap.clockOutAt.trim() : null;

    this.daily = {
      date: nextDate,
      totalKeys: nextKeys,
      totalClicks: nextClicks,
      clockOutAt: nextClockOut,
    };

    if (prevClockOut !== nextClockOut) {
      this.render(true);
    } else {
      this.updateDailyCounterFast(false);
    }
  }

  private openSkill(skillId: string): void {
    if (this.demoMode) {
      this.demoClickHandler?.(skillId);
      if (this.dailyChipEl) {
        this.dailyChipEl.classList.remove('is-clicked');
        void this.dailyChipEl.offsetWidth;
        this.dailyChipEl.classList.add('is-clicked');
      }
      return;
    }
    if (skillId === CAT_CAFE_SKILL_ID && this.onOpenCafeFn) {
      this.onOpenCafeFn();
      return;
    }
    if (skillId === CAT_PIANO_SKILL_ID && this.onOpenPianoFn) {
      this.onOpenPianoFn();
      return;
    }
    if (!this.isTauriFn()) return;
    void invoke('skills_open_window', { id: skillId }).catch(() => {});
  }

  private buildChips(): SkillDockCustomChip[] {
    const chips: SkillDockCustomChip[] = [];
    const zh = isZhLocale();

    if (this.hasActiveDailyStatsChip()) {
      const keysText = formatCompactCount(this.daily.totalKeys);
      const clicksText = formatCompactCount(this.daily.totalClicks);
      const clockedOut = Boolean(this.daily.clockOutAt);
      const tooltip = zh
        ? clockedOut
          ? `今日打字战绩 · ${keysText} 键 / ${clicksText} 点击 · 已下班 ${this.daily.clockOutAt}（点击打开）`
          : `今日打字战绩 · ${keysText} 键 / ${clicksText} 点击（点击打开战绩卡）`
        : clockedOut
          ? `Daily Typing Report · ${keysText} keys / ${clicksText} clicks · Clocked out ${this.daily.clockOutAt}`
          : `Daily Typing Report · ${keysText} keys / ${clicksText} clicks (Click to open)`;

      chips.push({
        id: DAILY_STATS_SKILL_ID,
        accent: clockedOut ? 'lime' : 'violet',
        iconSvg: ICON_DAILY_STATS_SVG,
        valueText: keysText,
        unitText: zh ? '键' : 'keys',
        badgeText: clockedOut ? (zh ? '已下班' : 'Off') : undefined,
        tooltip,
        onClick: () => this.openSkill(DAILY_STATS_SKILL_ID),
      });
    }

    if (this.hasActiveCafeChip() && chips.length < SKILL_DOCK_MAX_SLOTS) {
      const cupsText = String(this.cafeTodayCups);
      chips.push({
        id: CAT_CAFE_SKILL_ID,
        accent: 'amber',
        iconSvg: ICON_CAFE_SVG,
        valueText: cupsText,
        unitText: zh ? '杯' : 'cups',
        tooltip: zh
          ? `猫猫咖啡厅 · 今日已冲泡 ${cupsText} 杯（点击开张）`
          : `Cat Café · ${cupsText} cups brewed today (Click to open)`,
        onClick: () => this.openSkill(CAT_CAFE_SKILL_ID),
      });
    }

    if (this.hasActivePianoChip() && chips.length < SKILL_DOCK_MAX_SLOTS) {
      chips.push({
        id: CAT_PIANO_SKILL_ID,
        accent: 'amber',
        iconSvg: CAT_PIANO_DOCK_ICON_SVG,
        valueText: zh ? '钢琴厅' : 'Piano',
        tooltip: zh
          ? '猫猫钢琴厅 · 点击展开 3D 三角钢琴舞台'
          : 'Cat Concert Piano · Click to open 3D Grand Piano',
        onClick: () => this.openSkill(CAT_PIANO_SKILL_ID),
      });
    }

    // Open Skill custom bottom-dock slots published by installed & enabled skills via KuroSkill.dock.set(...)
    if (!this.demoMode && chips.length < SKILL_DOCK_MAX_SLOTS) {
      const enabledMap = new Map<string, InstalledSkillMeta>();
      for (const s of this.installedSkills) {
        if (s.enabled) enabledMap.set(s.id, s);
      }
      const ordered = Object.values(this.customSlots).sort((a, b) => b.updatedAt - a.updatedAt);
      for (const slot of ordered) {
        if (chips.length >= SKILL_DOCK_MAX_SLOTS) break;
        if (
          slot.skillId === DAILY_STATS_SKILL_ID ||
          slot.skillId === CAT_CAFE_SKILL_ID ||
          slot.skillId === CAT_PIANO_SKILL_ID
        ) {
          continue;
        }
        if (this.isTauriFn() && !enabledMap.has(slot.skillId)) continue;
        if (!isSkillPinnedToDock(slot.skillId)) continue;
        chips.push({
          id: slot.skillId,
          accent: slot.accent,
          valueText: slot.valueText,
          unitText: slot.unitText,
          badgeText: slot.badgeText,
          tooltip: slot.tooltip,
          onClick: () => this.openSkill(slot.skillId),
        });
      }
    }

    if (this.demoMode && this.demoExtraChips.length > 0) {
      for (const extra of this.demoExtraChips) {
        if (chips.length >= SKILL_DOCK_MAX_SLOTS) break;
        chips.push(extra);
      }
    }

    return chips.slice(0, SKILL_DOCK_MAX_SLOTS);
  }

  private updateDailyCounterFast(pulse: boolean): void {
    if (!this.dailyValueEl || !this.dailyChipEl) {
      this.render(false);
      return;
    }
    const zh = isZhLocale();
    const keysText = formatCompactCount(this.daily.totalKeys);
    const clicksText = formatCompactCount(this.daily.totalClicks);
    this.dailyValueEl.textContent = keysText;
    const clockedOut = Boolean(this.daily.clockOutAt);
    this.dailyChipEl.title = zh
      ? clockedOut
        ? `今日打字战绩 · ${keysText} 键 / ${clicksText} 点击 · 已下班 ${this.daily.clockOutAt}（点击打开）`
        : `今日打字战绩 · ${keysText} 键 / ${clicksText} 点击（点击打开战绩卡）`
      : clockedOut
        ? `Daily Typing Report · ${keysText} keys / ${clicksText} clicks · Clocked out ${this.daily.clockOutAt}`
        : `Daily Typing Report · ${keysText} keys / ${clicksText} clicks (Click to open)`;

    if (pulse) {
      this.dailyChipEl.classList.add('is-ticking');
      if (this.tickPulseTimer !== null) {
        window.clearTimeout(this.tickPulseTimer);
      }
      this.tickPulseTimer = window.setTimeout(() => {
        this.tickPulseTimer = null;
        this.dailyChipEl?.classList.remove('is-ticking');
      }, 170);
    }
  }

  private syncRustHitTest(active: boolean): void {
    if (this.lastReportedActive === active) return;
    this.lastReportedActive = active;
    this.onVisibilityChangeFn?.(active);
    if (!this.isTauriFn()) return;
    void invoke('set_skill_dock_active', { active }).catch(() => {});
  }

  private render(forceRebuild: boolean): void {
    if (!this.rootEl || this.disposed) return;

    const chips = this.isSuppressed() ? [] : this.buildChips();
    const shouldShow = chips.length > 0;

    if (!shouldShow) {
      this.rootEl.classList.add('hidden');
      this.syncRustHitTest(false);
      return;
    }

    this.rootEl.classList.remove('hidden');
    this.syncRustHitTest(true);

    const sig = chips
      .map((c) => `${c.id}|${c.accent || ''}|${c.valueText}|${c.unitText || ''}|${c.badgeText || ''}`)
      .join('||');

    if (!forceRebuild && sig === this.lastRenderedSignature && this.dailyValueEl) {
      this.updateDailyCounterFast(false);
      return;
    }

    this.lastRenderedSignature = sig;
    this.dailyValueEl = null;
    this.dailyChipEl = null;

    const tray = document.createElement('div');
    tray.className = 'skill-dock-tray' + (chips.length > 1 ? ' is-multi' : '');

    chips.forEach((chip, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'skill-dock-sep';
        sep.setAttribute('aria-hidden', 'true');
        tray.appendChild(sep);
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `skill-dock-chip accent-${chip.accent || 'violet'}`;
      btn.dataset.skillId = chip.id;
      if (chip.tooltip) {
        btn.title = chip.tooltip;
        btn.setAttribute('aria-label', chip.tooltip);
      }

      const dot = document.createElement('span');
      dot.className = 'skill-dock-dot';
      dot.setAttribute('aria-hidden', 'true');
      btn.appendChild(dot);

      if (chip.iconSvg) {
        const ico = document.createElement('span');
        ico.className = 'skill-dock-ico';
        ico.setAttribute('aria-hidden', 'true');
        ico.innerHTML = chip.iconSvg;
        btn.appendChild(ico);
      }

      const val = document.createElement('span');
      val.className = 'skill-dock-val';
      val.textContent = chip.valueText;
      btn.appendChild(val);

      if (chip.unitText) {
        const unit = document.createElement('span');
        unit.className = 'skill-dock-unit';
        unit.textContent = chip.unitText;
        btn.appendChild(unit);
      }

      if (chip.badgeText) {
        const badge = document.createElement('span');
        badge.className = 'skill-dock-badge';
        badge.textContent = chip.badgeText;
        btn.appendChild(badge);
      }

      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.lastDomClickAt = performance.now();
        chip.onClick?.();
      });

      if (chip.id === DAILY_STATS_SKILL_ID) {
        this.dailyChipEl = btn;
        this.dailyValueEl = val;
      }

      tray.appendChild(btn);
    });

    this.rootEl.replaceChildren(tray);
    this.onVisibilityChangeFn?.(true);
  }
}
