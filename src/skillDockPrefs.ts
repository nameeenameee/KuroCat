export const SKILL_DOCK_PINNED_STORAGE_KEY = 'kurocat_skill_dock_pinned_v1';
export const SKILL_DOCK_EVENT_PIN = 'kuro-skill-dock-pin';
export const SKILL_DOCK_MAX_SLOTS = 3;
export const SKILL_DOCK_CUSTOM_SLOTS_STORAGE_KEY = 'kurocat_skill_dock_custom_slots_v1';

export interface SkillDockPinEventPayload {
  skillId: string;
  pinned: boolean;
}

export interface PersistedCustomDockSlot {
  skillId: string;
  accent: 'violet' | 'lime' | 'amber';
  valueText: string;
  unitText?: string;
  badgeText?: string;
  tooltip?: string;
  updatedAt: number;
}

const DEFAULT_PINNED_SKILL_IDS = new Set<string>(['daily-typing-report']);
const BUILTIN_SKILL_DOCK_IDS = new Set<string>(['daily-typing-report', 'cat-cafe', 'cat-piano']);

export function loadCustomSkillDockSlots(): Record<string, PersistedCustomDockSlot> {
  try {
    const raw = window.localStorage.getItem(SKILL_DOCK_CUSTOM_SLOTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PersistedCustomDockSlot> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const valueText = typeof rec.valueText === 'string' ? rec.valueText.trim().slice(0, 24) : '';
      if (!valueText) continue;
      const accentRaw = rec.accent;
      const accent: 'violet' | 'lime' | 'amber' =
        accentRaw === 'lime' || accentRaw === 'amber' ? accentRaw : 'violet';
      out[k] = {
        skillId: k,
        accent,
        valueText,
        unitText: typeof rec.unitText === 'string' ? rec.unitText.trim().slice(0, 10) : undefined,
        badgeText: typeof rec.badgeText === 'string' ? rec.badgeText.trim().slice(0, 12) : undefined,
        tooltip: typeof rec.tooltip === 'string' ? rec.tooltip.trim().slice(0, 96) : undefined,
        updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCustomSkillDockSlot(slot: PersistedCustomDockSlot): Record<string, PersistedCustomDockSlot> {
  const next = { ...loadCustomSkillDockSlots(), [slot.skillId]: slot };
  try {
    window.localStorage.setItem(SKILL_DOCK_CUSTOM_SLOTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function removeCustomSkillDockSlot(skillId: string): Record<string, PersistedCustomDockSlot> {
  const next = { ...loadCustomSkillDockSlots() };
  delete next[skillId];
  try {
    window.localStorage.setItem(SKILL_DOCK_CUSTOM_SLOTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function supportsSkillDock(skill: { id?: string | null; permissions?: string[] }): boolean {
  const id = typeof skill?.id === 'string' ? skill.id : '';
  if (!id) return false;
  if (BUILTIN_SKILL_DOCK_IDS.has(id)) return true;
  const custom = loadCustomSkillDockSlots();
  return Boolean(custom[id]);
}

export function loadSkillDockPinnedMap(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(SKILL_DOCK_PINNED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k === 'string' && typeof v === 'boolean') {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function isSkillPinnedToDock(skillId: string): boolean {
  const map = loadSkillDockPinnedMap();
  if (typeof map[skillId] === 'boolean') {
    return map[skillId];
  }
  if (DEFAULT_PINNED_SKILL_IDS.has(skillId)) return true;
  // Skills that actively publish a custom bottom-dock slot default to pinned until the user unpins them.
  const custom = loadCustomSkillDockSlots();
  return Boolean(custom[skillId]);
}

export function setSkillPinnedToDock(skillId: string, pinned: boolean): Record<string, boolean> {
  const next = { ...loadSkillDockPinnedMap(), [skillId]: Boolean(pinned) };
  try {
    window.localStorage.setItem(SKILL_DOCK_PINNED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}
