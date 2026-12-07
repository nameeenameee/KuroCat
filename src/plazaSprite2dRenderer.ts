import type { Sprite2DLayerKey, Sprite2DSpec } from './wardrobeTypes';

export interface PlazaSprite2DFrameState {
  dt: number;
  catCenterX: number;
  catTopY: number;
  catBaseY: number;
  catHeight: number;
  kbCenterY: number;
  kbHeight: number;
  lookX: number;
  lookY: number;
  leftTapTarget: number;
  rightTapTarget: number;
  leftOffsetX: number;
  rightOffsetX: number;
  squash: number;
  headTilt: number;
  purrShift: number;
  scruffAmount: number;
  scruffSwing: number;
  petEnergy: number;
  boopAmount: number;
  sleepAmount: number;
  blinkProgress: number;
  privacyMode: boolean;
}

/**
 * Desktop Canvas 2D renderer for Skin Plaza `kind: "sprite_2d"` layered characters.
 * Integrates cleanly with KuroCat's real 2D mechanical keyboard, mouse, Edge-Peek,
 * scruff drag, pet/boop/sleep/privacy modes, and strictly uses phase-accumulated timers.
 */
export class PlazaSprite2DRenderer {
  private spec: Sprite2DSpec | null = null;
  private specSig = '';
  private images = new Map<Sprite2DLayerKey, HTMLImageElement>();
  private onImageReady: (() => void) | null = null;

  // Strictly phase-accumulated animation clocks (no elapsed * dynamicFreq glitches)
  private breathPhase = 0;
  private tailPhase = 0;
  private leftTap = 0;
  private rightTap = 0;

  public setOnImageReady(cb: (() => void) | null): void {
    this.onImageReady = cb;
  }

  public isActive(): boolean {
    return this.spec !== null;
  }

  public shouldShowKeyboard(): boolean {
    return this.spec ? this.spec.showKuroKeyboard !== false : true;
  }

  public setSpec(spec: Sprite2DSpec | null): void {
    if (!spec || !spec.layers || Object.keys(spec.layers).length === 0) {
      if (this.spec !== null) {
        this.spec = null;
        this.specSig = '';
        this.images.clear();
      }
      return;
    }

    const sig = Object.entries(spec.layers)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v?.assetId || ''}:${v?.dataUrl ? v.dataUrl.length : v?.url || ''}`)
      .join('|');
    if (sig === this.specSig && this.spec) {
      this.spec = spec;
      return;
    }

    this.spec = spec;
    this.specSig = sig;
    this.images.clear();

    const loadToken = sig;
    for (const [k, ref] of Object.entries(spec.layers)) {
      if (!ref) continue;
      const src = ref.dataUrl || ref.url;
      if (!src) continue;
      const img = new Image();
      if (!src.startsWith('data:')) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => {
        if (this.specSig !== loadToken) return;
        this.images.set(k as Sprite2DLayerKey, img);
        this.onImageReady?.();
      };
      img.src = src;
    }
  }

  public clear(): void {
    this.setSpec(null);
  }

  private computeTransform(state: PlazaSprite2DFrameState): {
    cx: number;
    cy: number;
    boxSize: number;
    sx: number;
    sy: number;
    rot: number;
  } {
    const dt = Math.min(0.05, Math.max(0.001, state.dt));
    const breathFreq = state.sleepAmount > 0.35 ? 1.35 : 2.35;
    const tailFreq = state.sleepAmount > 0.35 ? 1.1 : 3.0;
    this.breathPhase = (this.breathPhase + dt * breathFreq) % (Math.PI * 2);
    this.tailPhase = (this.tailPhase + dt * tailFreq) % (Math.PI * 2);

    // Smooth snappy rise + natural spring decay for left & right paw strikes
    const riseRate = Math.min(1, dt * 36);
    const fallRate = Math.min(1, dt * 15);
    this.leftTap +=
      (state.leftTapTarget - this.leftTap) * (state.leftTapTarget > this.leftTap ? riseRate : fallRate);
    this.rightTap +=
      (state.rightTapTarget - this.rightTap) * (state.rightTapTarget > this.rightTap ? riseRate : fallRate);

    const amp = this.spec?.breathAmp ?? 0.025;
    const breath = Math.sin(this.breathPhase) * amp * (1 + state.sleepAmount * 0.45);
    const typingSquash = Math.max(-0.08, Math.min(0.12, state.squash * 0.07));
    const scruffStretch = state.scruffAmount * 0.08;

    const sy = 1 + breath - typingSquash + scruffStretch;
    const sx = 1 - breath * 0.55 + typingSquash * 0.65 - scruffStretch * 0.55;

    // Fit cleanly right above KuroCat's 2D mechanical keyboard so the sprite rests naturally on the desk
    // (bottom 80%..100% tucks neatly behind the 316..390 keyboard deck with zero floating gap or bottom bleed)
    const kbTop = state.kbCenterY - state.kbHeight * 0.5;
    const boxSize = Math.max(216, Math.min(268, state.catHeight * 1.18));
    const petBob = state.petEnergy > 0.05 ? -Math.abs(Math.sin(this.breathPhase * 2.4)) * 5 * state.petEnergy : 0;
    const boopLift = state.boopAmount > 0.02 ? -state.boopAmount * 7 : 0;
    const scruffLift = -state.scruffAmount * 22;

    const cx = state.catCenterX + state.purrShift;
    const cy =
      (this.shouldShowKeyboard() ? kbTop - boxSize * 0.26 : state.catTopY + state.catHeight * 0.52) +
      petBob +
      boopLift +
      scruffLift;
    const rot =
      state.headTilt * 0.28 +
      state.scruffSwing * 0.24 * Math.max(0.25, state.scruffAmount) +
      (this.rightTap - this.leftTap) * 0.028;

    return { cx, cy, boxSize, sx, sy, rot };
  }

  private drawLayer(
    ctx: CanvasRenderingContext2D,
    key: Sprite2DLayerKey,
    boxSize: number,
    extraRotDeg = 0,
    extraDx = 0,
    extraDy = 0,
  ): void {
    const img = this.images.get(key);
    const ref = this.spec?.layers[key];
    if (!img || !ref) return;
    const scale = ref.scale ?? 1;
    const px = ((ref.pivotX ?? 0.5) - 0.5) * boxSize;
    const py = ((ref.pivotY ?? 0.5) - 0.5) * boxSize;
    ctx.save();
    ctx.translate((ref.x ?? 0) * boxSize * 0.5 + extraDx + px, (ref.y ?? 0) * boxSize * 0.5 + extraDy + py);
    if (extraRotDeg) ctx.rotate((extraRotDeg * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.drawImage(img, -boxSize / 2 - px, -boxSize / 2 - py, boxSize, boxSize);
    ctx.restore();
  }

  private lastTransform: { cx: number; cy: number; boxSize: number; sx: number; sy: number; rot: number } | null = null;

  /** Layer 1 (behind keyboard): tail, base body, cursor-tracking eyes, expressions & overlay. */
  public renderBody(ctx: CanvasRenderingContext2D, state: PlazaSprite2DFrameState): void {
    if (!this.spec) return;
    const tf = this.computeTransform(state);
    this.lastTransform = tf;

    ctx.save();
    ctx.translate(tf.cx, tf.cy);
    ctx.rotate(tf.rot);
    ctx.scale(tf.sx, tf.sy);

    this.drawLayer(ctx, 'tail', tf.boxSize, Math.sin(this.tailPhase) * 9);
    this.drawLayer(ctx, 'base', tf.boxSize);
    this.drawLayer(
      ctx,
      'eyes',
      tf.boxSize,
      0,
      Math.max(-1, Math.min(1, state.lookX)) * tf.boxSize * 0.02,
      Math.max(-1, Math.min(1, state.lookY)) * tf.boxSize * 0.015,
    );

    if (state.privacyMode && this.images.has('privacy')) {
      this.drawLayer(ctx, 'privacy', tf.boxSize);
    } else if (state.sleepAmount > 0.45 && this.images.has('sleep')) {
      this.drawLayer(ctx, 'sleep', tf.boxSize);
    } else if (state.petEnergy > 0.25 && this.images.has('happy')) {
      this.drawLayer(ctx, 'happy', tf.boxSize);
    } else if (state.blinkProgress > 0.45 && this.images.has('blink')) {
      this.drawLayer(ctx, 'blink', tf.boxSize);
    }

    this.drawLayer(ctx, 'overlay', tf.boxSize);
    ctx.restore();
  }

  /** Layer 3 (in front of keyboard): left & right paws slapping real pressed keys. */
  public renderPaws(ctx: CanvasRenderingContext2D, state: PlazaSprite2DFrameState): void {
    if (!this.spec) return;
    const tf = this.lastTransform ?? this.computeTransform(state);

    ctx.save();
    ctx.translate(tf.cx, tf.cy);
    ctx.rotate(tf.rot);
    ctx.scale(tf.sx, tf.sy);

    const strikeDrop = tf.boxSize * 0.075;

    const lpRef = this.spec.layers.leftPaw;
    if (this.leftTap > 0.35 && this.images.has('leftPawDown')) {
      this.drawLayer(ctx, 'leftPawDown', tf.boxSize, 0, state.leftOffsetX, this.leftTap * tf.boxSize * 0.02);
    } else {
      const restDeg = lpRef?.restDeg ?? 0;
      const tapDeg = lpRef?.tapDeg ?? -16;
      const deg = restDeg + (tapDeg - restDeg) * this.leftTap;
      this.drawLayer(ctx, 'leftPaw', tf.boxSize, deg, state.leftOffsetX, this.leftTap * strikeDrop);
    }

    const rpRef = this.spec.layers.rightPaw;
    if (this.rightTap > 0.35 && this.images.has('rightPawDown')) {
      this.drawLayer(ctx, 'rightPawDown', tf.boxSize, 0, state.rightOffsetX, this.rightTap * tf.boxSize * 0.02);
    } else {
      const restDeg = rpRef?.restDeg ?? 0;
      const tapDeg = rpRef?.tapDeg ?? 16;
      const deg = restDeg + (tapDeg - restDeg) * this.rightTap;
      this.drawLayer(ctx, 'rightPaw', tf.boxSize, deg, state.rightOffsetX, this.rightTap * strikeDrop);
    }

    ctx.restore();
  }

  public getCrownAnchor(): { x: number; y: number; tilt: number } {
    const tf = this.lastTransform;
    if (!tf) return { x: 196, y: 92, tilt: 0 };
    return {
      x: tf.cx,
      y: tf.cy - tf.boxSize * 0.44,
      tilt: tf.rot,
    };
  }
}
