/**
 * Lightweight global-shared knitting progress & wearable Santa Hat persistence.
 * Zero external dependencies, ~150-byte localStorage footprint, 30s write throttling.
 */

export const KNITTING_STORAGE_KEY = 'kurocat_knitting_v1';
export const KNITTING_TARGET_SECONDS = 90 * 60; // 1.5 hours (90 minutes) = 5,400 seconds
export const KNITTING_MAX_SESSION_SECONDS = 18 * 60; // 18 min post-unlock fun-knitting cap -> then 0-FPS sleep (never cuts off before unlock!)

export type KnittingStage = 0 | 1 | 2 | 3;

export interface KnittingPersistedState {
  /** Whether resting cat knits before sleeping (default true). */
  enabled: boolean;
  /** Cumulative seconds spent knitting across all cats (shared globally). */
  totalSeconds: number;
  /** Unlocked automatically when totalSeconds >= KNITTING_TARGET_SECONDS. */
  santaHatUnlocked: boolean;
  /** Whether the handmade Santa Hat is currently worn on the cat's head. */
  wearSantaHat: boolean;
  /** Whether the user has explicitly closed the one-time unlock bubble (never repeats once true). */
  santaHatBubbleDismissed: boolean;
  /** Total knitting sessions started (for subtle cozy stats). */
  sessionsCount: number;
}

export interface KnittingSnapshot extends KnittingPersistedState {
  targetSeconds: number;
  /** Normalized progress in [0, 1]. */
  progress: number;
  /** Visual growth stage: 0=brim cast-on, 1=crimson body, 2=curved cone tip, 3=finished Santa hat. */
  stage: KnittingStage;
  /** True while the cat is actively knitting right now. */
  active: boolean;
  /** Seconds knitted in the current uninterrupted rest session. */
  sessionSeconds: number;
}

export const DEFAULT_KNITTING_PERSISTED: KnittingPersistedState = {
  enabled: true,
  totalSeconds: 0,
  santaHatUnlocked: false,
  wearSantaHat: false,
  santaHatBubbleDismissed: false,
  sessionsCount: 0,
};

export function resolveKnittingStage(progress: number, unlocked: boolean): KnittingStage {
  if (unlocked || progress >= 1) return 3;
  if (progress >= 0.65) return 2;
  if (progress >= 0.25) return 1;
  return 0;
}

export function normalizeKnittingPersisted(raw: unknown): KnittingPersistedState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_KNITTING_PERSISTED };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === undefined ? true : Boolean(obj.enabled);
  const rawSec = Number(obj.totalSeconds);
  const totalSeconds = Number.isFinite(rawSec) && rawSec > 0 ? Math.min(KNITTING_TARGET_SECONDS * 99, rawSec) : 0;
  const santaHatUnlocked = Boolean(obj.santaHatUnlocked) || totalSeconds >= KNITTING_TARGET_SECONDS;
  const wearSantaHat = santaHatUnlocked && Boolean(obj.wearSantaHat);
  const santaHatBubbleDismissed = santaHatUnlocked && Boolean(obj.santaHatBubbleDismissed);
  const rawSessions = Number(obj.sessionsCount);
  const sessionsCount = Number.isFinite(rawSessions) && rawSessions > 0 ? Math.floor(rawSessions) : 0;
  return {
    enabled,
    totalSeconds,
    santaHatUnlocked,
    wearSantaHat,
    santaHatBubbleDismissed,
    sessionsCount,
  };
}

/**
 * Monotonic merge for cross-window / host knitting state sync:
 * - `totalSeconds` & `sessionsCount` never regress backwards
 * - `santaHatUnlocked` is sticky true once unlocked
 * - `santaHatBubbleDismissed` is one-time sticky true once dismissed
 * - `wearSantaHat` & `enabled` honor explicit incoming updates (gated by unlock)
 */
export function mergeKnittingPersisted(
  base: KnittingPersistedState,
  incoming: unknown,
): KnittingPersistedState {
  const cur = normalizeKnittingPersisted(base);
  if (!incoming || typeof incoming !== 'object') {
    return cur;
  }
  const obj = incoming as Record<string, unknown>;
  const rawSec = Number(obj.totalSeconds);
  const incSec = Number.isFinite(rawSec) && rawSec > 0 ? Math.min(KNITTING_TARGET_SECONDS * 99, rawSec) : 0;
  const totalSeconds = Math.max(cur.totalSeconds, incSec);
  const rawSessions = Number(obj.sessionsCount);
  const incSessions = Number.isFinite(rawSessions) && rawSessions > 0 ? Math.floor(rawSessions) : 0;
  const sessionsCount = Math.max(cur.sessionsCount, incSessions);
  const santaHatUnlocked =
    cur.santaHatUnlocked || Boolean(obj.santaHatUnlocked) || totalSeconds >= KNITTING_TARGET_SECONDS;
  const santaHatBubbleDismissed =
    santaHatUnlocked && (cur.santaHatBubbleDismissed || Boolean(obj.santaHatBubbleDismissed));
  const wearSantaHat =
    santaHatUnlocked && (obj.wearSantaHat !== undefined ? Boolean(obj.wearSantaHat) : cur.wearSantaHat);
  const enabled = obj.enabled !== undefined ? Boolean(obj.enabled) : cur.enabled;
  return {
    enabled,
    totalSeconds,
    santaHatUnlocked,
    wearSantaHat,
    santaHatBubbleDismissed,
    sessionsCount,
  };
}

export function buildKnittingSnapshot(
  persisted: KnittingPersistedState,
  runtime: { active?: boolean; sessionSeconds?: number; targetSeconds?: number } = {},
): KnittingSnapshot {
  const targetSeconds = Math.max(1, runtime.targetSeconds ?? KNITTING_TARGET_SECONDS);
  const progress = Math.max(0, Math.min(1, persisted.totalSeconds / targetSeconds));
  const unlocked = persisted.santaHatUnlocked || progress >= 1;
  return {
    ...persisted,
    santaHatUnlocked: unlocked,
    wearSantaHat: unlocked && persisted.wearSantaHat,
    santaHatBubbleDismissed: unlocked && persisted.santaHatBubbleDismissed,
    targetSeconds,
    progress,
    stage: resolveKnittingStage(progress, unlocked),
    active: Boolean(runtime.active),
    sessionSeconds: Math.max(0, runtime.sessionSeconds ?? 0),
  };
}

export function loadKnittingPersisted(storageKey = KNITTING_STORAGE_KEY): KnittingPersistedState {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return { ...DEFAULT_KNITTING_PERSISTED };
    return normalizeKnittingPersisted(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_KNITTING_PERSISTED };
  }
}

export function saveKnittingPersisted(state: KnittingPersistedState, storageKey = KNITTING_STORAGE_KEY): void {
  try {
    const clean = normalizeKnittingPersisted(state);
    window.localStorage.setItem(storageKey, JSON.stringify(clean));
  } catch {
    // Ignore restricted/private storage environments
  }
}

export function formatKnittingDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }
  if (m > 0) {
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }
  return `${s}s`;
}
