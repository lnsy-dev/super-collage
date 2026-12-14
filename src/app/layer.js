/* ═══════════════════════════════════════════════════════════════════
   Layer class
   ═══════════════════════════════════════════════════════════════════ */

import { State } from './state.js';
import { isAllocatable, fitCanvasDims } from './canvas-limits.js';

export function textLayerName(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, 20) : 'Text';
}

export function syncTextLayerName(layer) {
  if (!layer?.isText) return;
  const derived = textLayerName(layer.text);
  if (layer.name === derived) return;
  const suffix = layer.name.slice(derived.length);
  if (layer.name.startsWith(derived) && /^( copy)+$/.test(suffix)) return;
  layer.name = derived;
}

export class Layer {
  constructor(data = {}) {
    this.id = data.id || crypto.randomUUID();
    this.projectId = data.projectId || (State.project && State.project.id);
    this.pageId = data.pageId || (State.pageId || null);
    this.name = data.name || 'Layer';
    this.visible = data.visible !== false;
    this.locked = data.locked || false;
    this.x = data.x ?? 0;
    this.y = data.y ?? 0;
    this.width = data.width || 100;
    this.height = data.height || 100;
    // Clamp intrinsic size to the browser's canvas allocation envelope:
    // oversized dimensions silently produce dead 0×0 mask/processed
    // canvases whose every readback or encode throws IndexSizeError.
    this.setNaturalSize(data.naturalWidth || data.width || 100, data.naturalHeight || data.height || 100);
    this.rotation = data.rotation ?? 0;
    this.flipH = data.flipH || false;
    this.flipV = data.flipV || false;
    this.brightness = data.brightness ?? 0;
    this.contrast = data.contrast ?? 0;
    this.saturation = data.saturation ?? -100;
    this.invert = data.invert || false;
    this.halftoneType = data.halftoneType || 'none';
    this.halftoneSize = data.halftoneSize ?? 8;
    this.halftoneAngle = data.halftoneAngle ?? 45;
    // Spectrolite separation methods (see separation-methods.js).
    // separationStyle: 'lut' (project LUT) | 'posterize' | 'cmykish'
    this.separationStyle = data.separationStyle || 'lut';
    this.halftoneShape = data.halftoneShape || 'circle';   // screen dot shape
    this.ditherMethod = data.ditherMethod || 'atkinson';  // error-diffusion kernel
    this.ditherScale = data.ditherScale ?? 1;
    this.ditherThreshold = data.ditherThreshold ?? 0.5;
    this.sepAngles = Array.isArray(data.sepAngles) ? data.sepAngles.slice() : null;
    this.posterizeConfig = data.posterizeConfig ? { ...data.posterizeConfig } : null;
    this.cmykishConfig = data.cmykishConfig ? { ...data.cmykishConfig } : null;
    this.inkOpacities = Array.isArray(data.inkOpacities) ? data.inkOpacities.slice() : null;
    // Palette kept when switching a sep layer to cmykish (which reassigns
    // separationColors to the 4 C/M/Y/K inks) and back.
    this.sepPaletteDefault = Array.isArray(data.sepPaletteDefault) ? data.sepPaletteDefault.slice() : null;
    this.color = data.color || '#010101';
    // Mixed ink recipe for Color Layers: { [hex]: coveragePercent 0-100 } of
    // constituent inks. When present, exports split this layer into a separate
    // grayscale plate per constituent ink at that coverage density.
    this.mixedInks = data.mixedInks ? { ...data.mixedInks } : null;
    this.colorMode = data.colorMode || 'solid';
    this.gradient = data.gradient ? JSON.parse(JSON.stringify(data.gradient)) : {
      type: 'linear',
      angle: 0,
      centerX: 0.5,
      centerY: 0.5,
      stops: [
        { color: '#010101', position: 0 },
        { color: '#0078bf', position: 1 },
      ],
      poles: [],
    };
    this.pattern = data.pattern ? JSON.parse(JSON.stringify(data.pattern)) : {
      type: 'stripes',
      color1: '#010101',
      color2: '#0078bf',
      size: 20,
      angle: 0,
    };
    // When set, the layer's gradient is rendered in this page-space
    // bounding box so a gradient can stretch continuously across a set of
    // selected/sub layers instead of filling each layer independently.
    this.gradientBounds = data.gradientBounds
      ? { x: data.gradientBounds.x, y: data.gradientBounds.y, width: data.gradientBounds.width, height: data.gradientBounds.height }
      : null;
    // Cloned, never aliased: a Layer built from another layer's toRecord()
    // (duplicate, diff mask, undo) must not share the source's arrays, or a
    // later link/unlink/delete on one layer silently rewrites the other's.
    // Self-references are dropped too — a deleted layer's id used to survive
    // in its own linkedIds when the array was shared.
    this.imageMaskIds = Array.isArray(data.imageMaskIds)
      ? data.imageMaskIds.filter(id => id && id !== this.id)
      : (data.imageMaskId ? [data.imageMaskId] : []);
    this.isMaskFor = data.isMaskFor || null;
    this.linkedIds = Array.isArray(data.linkedIds)
      ? data.linkedIds.filter(id => id && id !== this.id)
      : [];
    // Marks membership in one imported-project group (see Import Menu
    // Project): members of a group move/scale as a unit and can be split
    // apart later. Null for layers created normally.
    this.importedGroupId = data.importedGroupId || null;
    this.isSvg = data.isSvg || false;
    this.isColorSeparation = data.isColorSeparation || false;
    // Set on layers created by the fill-bucket tool (color-layer.js):
    // bucket clicks merge into the selected layer instead of spawning one.
    this.isColorFill = data.isColorFill || false;
    this.isText = data.isText || false;
    // 'line' = point type (one run, resize scales the glyphs);
    // 'box'  = paragraph type (wraps at the box width, resize reflows).
    this.textMode = data.textMode === 'box' ? 'box' : 'line';
    this.text = data.text || '';
    this.textFontFamily = data.textFontFamily || 'IBM Plex Serif';
    this.textFontSize = data.textFontSize ?? 96;
    this.textFontWeight = data.textFontWeight ?? 400;
    this.textFontStyle = data.textFontStyle || 'normal';
    this.textLetterSpacing = data.textLetterSpacing ?? 0;
    this.textLineHeight = data.textLineHeight ?? 1.2;
    this.textAlign = data.textAlign || 'left';
    if (this.isText) this.name = data.name ?? textLayerName(this.text);
    this.separationColors = data.separationColors || [];
    this.separationPlates = new Map();
    this.isShape = data.isShape || false;
    this.shapeType = data.shapeType || 'shape-rect';
    this.shapeHasFill = data.shapeHasFill !== false;
    this.shapeHasStroke = data.shapeHasStroke || false;
    this.shapeStrokeWidth = data.shapeStrokeWidth ?? 4;
    this.shapeStrokeColor = data.shapeStrokeColor || '#010101';
    this.shapeFillColor = data.shapeFillColor || '#010101';
    this.shapeSides = data.shapeSides ?? 6;
    this.shapeIsStar = data.shapeIsStar || false;
    this.shapeStarRatio = data.shapeStarRatio ?? 0.4;
    this.shapePath = data.shapePath || null;
    this._originalCanvas = null;
    this._processedCanvas = null;
    this._maskCanvas = null;
    this._dirty = true;
    this._processedAtZoom = null;
  }

  markDirty() {
    this._dirty = true;
  }

  /**
   * Set the intrinsic (natural) bitmap size, clamped into the browser's
   * canvas allocation envelope — the same guard the constructor applied.
   * Text layers grow natural size after construction on every box
   * resize/refit, so they must go through this: an oversized natural
   * silently produces dead 0×0 processed/render canvases whose readbacks
   * throw (the resize-then-flatten crash).
   */
  setNaturalSize(w, h) {
    // Allocatable sizes pass through untouched: text resizes must be able
    // to store fractional/exact dimensions exactly as before the guard.
    if (w > 0 && h > 0 && isAllocatable(w, h)) {
      this.naturalWidth = w;
      this.naturalHeight = h;
      return;
    }
    const fit = fitCanvasDims(w, h);
    this.naturalWidth = Math.max(1, fit.w);
    this.naturalHeight = Math.max(1, fit.h);
  }

  toRecord() {
    return {
      id: this.id,
      projectId: this.projectId,
      pageId: this.pageId,
      name: this.name,
      visible: this.visible,
      locked: this.locked,
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
      naturalWidth: this.naturalWidth,
      naturalHeight: this.naturalHeight,
      rotation: this.rotation,
      flipH: this.flipH,
      flipV: this.flipV,
      brightness: this.brightness,
      contrast: this.contrast,
      saturation: this.saturation,
      invert: this.invert,
      halftoneType: this.halftoneType,
      halftoneSize: this.halftoneSize,
      halftoneAngle: this.halftoneAngle,
      separationStyle: this.separationStyle,
      halftoneShape: this.halftoneShape,
      ditherMethod: this.ditherMethod,
      ditherScale: this.ditherScale,
      ditherThreshold: this.ditherThreshold,
      sepAngles: this.sepAngles ? this.sepAngles.slice() : null,
      posterizeConfig: this.posterizeConfig ? JSON.parse(JSON.stringify(this.posterizeConfig)) : null,
      cmykishConfig: this.cmykishConfig ? JSON.parse(JSON.stringify(this.cmykishConfig)) : null,
      inkOpacities: this.inkOpacities ? this.inkOpacities.slice() : null,
      sepPaletteDefault: this.sepPaletteDefault ? this.sepPaletteDefault.slice() : null,
      color: this.color,
      mixedInks: this.mixedInks ? { ...this.mixedInks } : null,
      colorMode: this.colorMode,
      gradient: JSON.parse(JSON.stringify(this.gradient)),
      gradientBounds: this.gradientBounds ? { ...this.gradientBounds } : null,
      pattern: JSON.parse(JSON.stringify(this.pattern)),
      imageMaskIds: this.imageMaskIds,
      isMaskFor: this.isMaskFor,
      linkedIds: this.linkedIds,
      importedGroupId: this.importedGroupId,
      isSvg: this.isSvg,
      isColorSeparation: this.isColorSeparation,
      isColorFill: this.isColorFill,
      isText: this.isText,
      textMode: this.textMode,
      text: this.text,
      textFontFamily: this.textFontFamily,
      textFontSize: this.textFontSize,
      textFontWeight: this.textFontWeight,
      textFontStyle: this.textFontStyle,
      textLetterSpacing: this.textLetterSpacing,
      textLineHeight: this.textLineHeight,
      textAlign: this.textAlign,
      separationColors: this.separationColors,
      isShape: this.isShape,
      shapeType: this.shapeType,
      shapeHasFill: this.shapeHasFill,
      shapeHasStroke: this.shapeHasStroke,
      shapeStrokeWidth: this.shapeStrokeWidth,
      shapeStrokeColor: this.shapeStrokeColor,
      shapeFillColor: this.shapeFillColor,
      shapeSides: this.shapeSides,
      shapeIsStar: this.shapeIsStar,
      shapeStarRatio: this.shapeStarRatio,
      shapePath: this.shapePath,
    };
  }

  static fromRecord(record) {
    const layer = new Layer(record);
    layer.separationPlates = new Map();
    layer._originalCanvas = null;
    layer._processedCanvas = null;
    layer._maskCanvas = null;
    layer._dirty = true;
    layer._processedAtZoom = null;
    return layer;
  }
}
