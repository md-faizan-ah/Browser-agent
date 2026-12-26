import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import { loadIconCatalogSamples, normalizeSvgMarkupForRaster } from './iconCatalog.ts';

const GRID_SIZE = 24;
const INK_BOX = 20;
const GRID_LEN = GRID_SIZE * GRID_SIZE;
const CACHE_VERSION = 'v2';

interface BitmapRefEntry {
  label: string;
  key: string;
  directional: boolean;
  isDropdownTrigger: boolean;
  expandedHint?: boolean;
  aspect: number;
  vec: Float32Array;
}

export interface BitmapRasterFeatures {
  aspect: number;
  vec: Float32Array;
  inkCoverage: number;
}

export interface BitmapMatchResult {
  label: string;
  score: number;
  margin: number;
  directional: boolean;
  isDropdownTrigger: boolean;
  expandedHint?: boolean;
  sourceKey: string;
}

/**
 * Rasterizes an SVG into a tight-cropped, aspect-preserved, smoothed 24x24
 * L2-normalized ink vector so orientation (chevron-down vs chevron-right) is preserved
 * while handling minor stroke thickness / padding variations across icon libraries.
 */
export function extractNormalizedSvgBitmap(rawSvg: string): BitmapRasterFeatures | null {
  const svg = normalizeSvgMarkupForRaster(rawSvg);
  if (!svg) return null;

  let pixels: Buffer;
  let w = 0;
  let h = 0;
  try {
    const rendered = new Resvg(svg, {
      fitTo: { mode: 'width', value: 48 },
      font: { loadSystemFonts: false },
    }).render();
    pixels = rendered.pixels;
    w = rendered.width;
    h = rendered.height;
  } catch {
    return null;
  }

  if (!w || !h || pixels.length < w * h * 4) return null;

  const ink = new Float32Array(w * h);
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  let totalInk = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const alpha = pixels[idx + 3] / 255;
      if (alpha <= 0.04) continue;
      // Combine alpha with darkness (in case an SVG has an explicit light fill)
      const lum = (0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2]) / 255;
      const val = alpha * (1 - lum * 0.85);
      if (val <= 0.05) continue;
      const pIdx = y * w + x;
      ink[pIdx] = val;
      totalInk += val;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY || totalInk <= 0.2) return null;

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const aspect = bw / Math.max(1, bh);

  // Resample tight ink box into centered INK_BOX x INK_BOX inside GRID_SIZE x GRID_SIZE
  const scale = INK_BOX / Math.max(bw, bh);
  const dstW = Math.max(1, bw * scale);
  const dstH = Math.max(1, bh * scale);
  const offX = (GRID_SIZE - dstW) / 2;
  const offY = (GRID_SIZE - dstH) / 2;

  const grid = new Float32Array(GRID_LEN);
  for (let gy = 0; gy < GRID_SIZE; gy++) {
    const sy = minY + (gy + 0.5 - offY) / scale - 0.5;
    if (sy < minY - 0.6 || sy > maxY + 0.6) continue;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(h - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));

    for (let gx = 0; gx < GRID_SIZE; gx++) {
      const sx = minX + (gx + 0.5 - offX) / scale - 0.5;
      if (sx < minX - 0.6 || sx > maxX + 0.6) continue;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(w - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));

      const v00 = ink[y0 * w + x0];
      const v10 = ink[y0 * w + x1];
      const v01 = ink[y1 * w + x0];
      const v11 = ink[y1 * w + x1];
      const interp =
        v00 * (1 - fx) * (1 - fy) +
        v10 * fx * (1 - fy) +
        v01 * (1 - fx) * fy +
        v11 * fx * fy;
      grid[gy * GRID_SIZE + gx] = interp;
    }
  }

  // Light 3x3 Gaussian smoothing so minor stroke-width/alignment differences still overlap cleanly
  const smoothed = new Float32Array(GRID_LEN);
  for (let gy = 0; gy < GRID_SIZE; gy++) {
    for (let gx = 0; gx < GRID_SIZE; gx++) {
      let acc = 0;
      for (let ky = -1; ky <= 1; ky++) {
        const ny = gy + ky;
        if (ny < 0 || ny >= GRID_SIZE) continue;
        const wy = ky === 0 ? 2 : 1;
        for (let kx = -1; kx <= 1; kx++) {
          const nx = gx + kx;
          if (nx < 0 || nx >= GRID_SIZE) continue;
          const wx = kx === 0 ? 2 : 1;
          acc += grid[ny * GRID_SIZE + nx] * wx * wy;
        }
      }
      smoothed[gy * GRID_SIZE + gx] = acc / 16;
    }
  }

  let normSq = 0;
  for (let i = 0; i < GRID_LEN; i++) {
    normSq += smoothed[i] * smoothed[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-6) return null;
  for (let i = 0; i < GRID_LEN; i++) {
    smoothed[i] /= norm;
  }

  return {
    aspect,
    vec: smoothed,
    inkCoverage: totalInk / (w * h),
  };
}

let cachedIndex: BitmapRefEntry[] | null = null;

function getCacheFilePath(): string {
  return path.join(os.tmpdir(), `axt-icon-bitmap-${CACHE_VERSION}.json`);
}

function computeCatalogDigest(keys: string[]): string {
  return crypto.createHash('sha1').update(keys.join('|')).digest('hex').slice(0, 16);
}

export function getBitmapReferenceIndex(): BitmapRefEntry[] {
  if (cachedIndex) return cachedIndex;

  const samples = loadIconCatalogSamples();
  const digest = computeCatalogDigest(samples.map((s) => s.key));
  const cacheFile = getCacheFilePath();

  try {
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && parsed.digest === digest && Array.isArray(parsed.entries)) {
        cachedIndex = parsed.entries.map((e: any) => ({
          label: String(e.label),
          key: String(e.key),
          directional: Boolean(e.directional),
          isDropdownTrigger: Boolean(e.isDropdownTrigger),
          expandedHint: e.expandedHint ? true : undefined,
          aspect: Number(e.aspect),
          vec: Float32Array.from(e.vec),
        }));
        return cachedIndex!;
      }
    }
  } catch {}

  const built: BitmapRefEntry[] = [];
  for (const sample of samples) {
    const feat = extractNormalizedSvgBitmap(sample.svg);
    if (!feat) continue;
    built.push({
      label: sample.label,
      key: sample.key,
      directional: sample.directional,
      isDropdownTrigger: sample.isDropdownTrigger,
      expandedHint: sample.expandedHint,
      aspect: feat.aspect,
      vec: feat.vec,
    });
  }

  cachedIndex = built;
  try {
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        digest,
        entries: built.map((e) => ({
          label: e.label,
          key: e.key,
          directional: e.directional,
          isDropdownTrigger: e.isDropdownTrigger,
          expandedHint: e.expandedHint,
          aspect: Number(e.aspect.toFixed(4)),
          vec: Array.from(e.vec, (n) => Number(n.toFixed(4))),
        })),
      })
    );
  } catch {}

  return built;
}

export function matchIconWithBitmapLibrary(rawSvg: string): BitmapMatchResult | null {
  const query = extractNormalizedSvgBitmap(rawSvg);
  if (!query) return null;

  const index = getBitmapReferenceIndex();
  if (index.length === 0) return null;

  const bestByLabel = new Map<
    string,
    {
      score: number;
      inner: number;
      entry: BitmapRefEntry;
    }
  >();

  for (let i = 0; i < index.length; i++) {
    const ref = index[i];
    const aspectDiff = Math.abs(Math.log(Math.max(0.15, query.aspect) / Math.max(0.15, ref.aspect)));
    if (aspectDiff > 0.75) continue;

    let dot = 0;
    const rv = ref.vec;
    const qv = query.vec;
    for (let k = 0; k < GRID_LEN; k++) {
      dot += qv[k] * rv[k];
    }
    const penalized = dot - aspectDiff * 0.08;
    const prev = bestByLabel.get(ref.label);
    if (!prev || penalized > prev.score) {
      let iDot = 0;
      let iNa = 0;
      let iNb = 0;
      for (let gy = 5; gy <= 18; gy++) {
        const rowOff = gy * GRID_SIZE;
        for (let gx = 5; gx <= 18; gx++) {
          const idx = rowOff + gx;
          const qa = qv[idx];
          const rb = rv[idx];
          iDot += qa * rb;
          iNa += qa * qa;
          iNb += rb * rb;
        }
      }
      const inner = iDot / (Math.sqrt(iNa * iNb) || 1);
      bestByLabel.set(ref.label, { score: penalized, inner, entry: ref });
    }
  }

  if (bestByLabel.size === 0) return null;

  const ranked = Array.from(bestByLabel.values()).sort((a, b) => b.score - a.score);
  const top = ranked[0];
  const secondScore = ranked[1]?.score ?? 0;
  const margin = top.score - secondScore;

  // Strict thresholds so uncertain / stylized icons cleanly fall through to Stage 2 CLIP
  if (top.entry.directional) {
    if (top.score >= 0.74 && (margin >= 0.05 || top.score >= 0.88)) {
      return {
        label: top.entry.label,
        score: top.score,
        margin,
        directional: true,
        isDropdownTrigger: top.entry.isDropdownTrigger,
        expandedHint: top.entry.expandedHint,
        sourceKey: top.entry.key,
      };
    }
    return null;
  }

  // Require interior-crop agreement alongside global cosine so circled icons
  // (e.g. user-circle vs help-circle vs clock) cannot match on their outer ring alone.
  const hasStrongMatch = top.score >= 0.9 && top.inner >= 0.86 && margin >= 0.04;
  const hasExactMatch = top.score >= 0.96 && top.inner >= 0.92;
  const hasDistinctMatch = top.score >= 0.85 && top.inner >= 0.83 && margin >= 0.08;
  if (hasStrongMatch || hasExactMatch || hasDistinctMatch) {
    return {
      label: top.entry.label,
      score: top.score,
      margin,
      directional: false,
      isDropdownTrigger: top.entry.isDropdownTrigger,
      expandedHint: top.entry.expandedHint,
      sourceKey: top.entry.key,
    };
  }

  return null;
}
