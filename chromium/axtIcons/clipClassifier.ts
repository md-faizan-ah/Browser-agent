import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import { AutoProcessor, CLIPVisionModelWithProjection, RawImage } from '@huggingface/transformers';
import { loadIconCatalogSamples, normalizeSvgMarkupForRaster, type LoadedIconSample } from './iconCatalog.ts';

const CLIP_MODEL_ID = 'Xenova/clip-vit-base-patch32';
const CLIP_CACHE_VERSION = 'v1';

interface ClipRefEntry {
  label: string;
  key: string;
  vec: Float32Array;
}

export interface ClipMatchResult {
  label: string;
  score: number;
  margin: number;
  sourceKey: string;
}

function normalizeVec(arr: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < arr.length; i++) sumSq += arr[i] * arr[i];
  const norm = Math.sqrt(sumSq) || 1;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
  return out;
}

function rasterizeSvgToRawImage(rawSvg: string): RawImage | null {
  const svg = normalizeSvgMarkupForRaster(rawSvg);
  if (!svg) return null;
  try {
    const rendered = new Resvg(svg, {
      fitTo: { mode: 'width', value: 192 },
      background: '#ffffff',
      font: { loadSystemFonts: false },
    }).render();
    if (!rendered.width || !rendered.height || rendered.pixels.length < rendered.width * rendered.height * 4) {
      return null;
    }
    return new RawImage(new Uint8ClampedArray(rendered.pixels), rendered.width, rendered.height, 4);
  } catch {
    return null;
  }
}

function selectClipReferenceSamples(): LoadedIconSample[] {
  const all = loadIconCatalogSamples().filter((s) => !s.directional);
  // Keep up to 3 diverse style representatives per concept (outline + filled) so CLIP loads/matches fast
  const perLabel = new Map<string, LoadedIconSample[]>();
  const packOrder: Record<LoadedIconSample['pack'], number> = {
    lucide: 0,
    'material-filled': 1,
    'tabler-filled': 2,
    'tabler-outline': 3,
    'material-outlined': 4,
  };
  for (const sample of all) {
    const list = perLabel.get(sample.label) || [];
    list.push(sample);
    perLabel.set(sample.label, list);
  }

  const chosen: LoadedIconSample[] = [];
  for (const list of perLabel.values()) {
    list.sort((a, b) => packOrder[a.pack] - packOrder[b.pack]);
    chosen.push(...list.slice(0, 3));
  }
  return chosen;
}

let clipRuntimePromise: Promise<{
  processor: any;
  visionModel: any;
  refs: ClipRefEntry[];
} | null> | null = null;
let clipRuntimeResolved: {
  processor: any;
  visionModel: any;
  refs: ClipRefEntry[];
} | null = null;
let clipFailedPermanently = false;

function getClipCachePath(): string {
  return path.join(os.tmpdir(), `axt-icon-clip-${CLIP_CACHE_VERSION}.json`);
}

async function embedImages(processor: any, visionModel: any, images: RawImage[]): Promise<Float32Array[]> {
  if (images.length === 0) return [];
  const inputs = await processor(images.length === 1 ? images[0] : images);
  const { image_embeds } = await visionModel(inputs);
  const dims = image_embeds.dims as number[];
  const dim = dims[dims.length - 1] || 512;
  const count = dims.length >= 2 ? dims[0] : 1;
  const rawData = image_embeds.data as Float32Array;
  const out: Float32Array[] = [];
  for (let i = 0; i < count; i++) {
    out.push(normalizeVec(rawData.slice(i * dim, (i + 1) * dim)));
  }
  return out;
}

async function initClipRuntime(): Promise<{
  processor: any;
  visionModel: any;
  refs: ClipRefEntry[];
} | null> {
  if (clipRuntimeResolved) return clipRuntimeResolved;
  if (clipFailedPermanently) return null;

  try {
    const [processor, visionModel] = await Promise.all([
      AutoProcessor.from_pretrained(CLIP_MODEL_ID),
      CLIPVisionModelWithProjection.from_pretrained(CLIP_MODEL_ID, { dtype: 'q8' }),
    ]);

    const refSamples = selectClipReferenceSamples();
    const digest = crypto
      .createHash('sha1')
      .update(`${CLIP_MODEL_ID}|${refSamples.map((s) => s.key).join('|')}`)
      .digest('hex')
      .slice(0, 16);
    const cachePath = getClipCachePath();

    let refs: ClipRefEntry[] | null = null;
    try {
      if (fs.existsSync(cachePath)) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (parsed && parsed.digest === digest && Array.isArray(parsed.refs)) {
          refs = parsed.refs.map((r: any) => ({
            label: String(r.label),
            key: String(r.key),
            vec: Float32Array.from(r.vec),
          }));
        }
      }
    } catch {}

    if (!refs) {
      refs = [];
      const BATCH_SIZE = 16;
      const validPairs: Array<{ sample: LoadedIconSample; image: RawImage }> = [];
      for (const s of refSamples) {
        const img = rasterizeSvgToRawImage(s.svg);
        if (img) validPairs.push({ sample: s, image: img });
      }
      for (let i = 0; i < validPairs.length; i += BATCH_SIZE) {
        const slice = validPairs.slice(i, i + BATCH_SIZE);
        const vecs = await embedImages(
          processor,
          visionModel,
          slice.map((p) => p.image)
        );
        for (let j = 0; j < slice.length && j < vecs.length; j++) {
          refs.push({
            label: slice[j].sample.label,
            key: slice[j].sample.key,
            vec: vecs[j],
          });
        }
      }
      try {
        fs.writeFileSync(
          cachePath,
          JSON.stringify({
            digest,
            refs: refs.map((r) => ({
              label: r.label,
              key: r.key,
              vec: Array.from(r.vec, (n) => Number(n.toFixed(5))),
            })),
          })
        );
      } catch {}
    }

    clipRuntimeResolved = { processor, visionModel, refs };
    return clipRuntimeResolved;
  } catch (err: any) {
    clipFailedPermanently = true;
    console.warn('[AXT Icons] CLIP Stage 2 initialization unavailable, continuing with Stage 1 only:', err?.message || err);
    return null;
  }
}

export function warmUpClipClassifier(): Promise<boolean> {
  if (clipRuntimeResolved) return Promise.resolve(true);
  if (clipFailedPermanently) return Promise.resolve(false);
  if (!clipRuntimePromise) {
    clipRuntimePromise = initClipRuntime();
  }
  return clipRuntimePromise.then((res) => Boolean(res));
}

export function isClipClassifierReady(): boolean {
  return Boolean(clipRuntimeResolved);
}

export async function classifyIconsWithClip(
  svgs: Array<{ hash: string; svg: string }>,
  options?: { waitForReady?: boolean; maxWaitMs?: number; chunkSize?: number; shouldYield?: () => boolean }
): Promise<Map<string, ClipMatchResult>> {
  const out = new Map<string, ClipMatchResult>();
  if (svgs.length === 0 || clipFailedPermanently) return out;

  let runtime = clipRuntimeResolved;
  if (!runtime) {
    if (!clipRuntimePromise) {
      clipRuntimePromise = initClipRuntime();
    }
    if (!options?.waitForReady) {
      // Do not stall live browser extraction if CLIP is still warming up on cold boot
      const waitMs = Math.max(0, Number(options?.maxWaitMs ?? 0));
      if (waitMs > 0) {
        runtime = await Promise.race([
          clipRuntimePromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
        ]);
      }
    } else {
      runtime = await clipRuntimePromise;
    }
  }

  if (!runtime || runtime.refs.length === 0) return out;

  const validItems: Array<{ hash: string; image: RawImage }> = [];
  for (const item of svgs) {
    if (options?.shouldYield?.()) break;
    const img = rasterizeSvgToRawImage(item.svg);
    if (img) validItems.push({ hash: item.hash, image: img });
  }
  if (validItems.length === 0) return out;

  const CLIP_INFER_CHUNK_SIZE = Math.max(1, Math.min(8, Number(options?.chunkSize ?? 2)));
  const vecs: Float32Array[] = [];
  for (let i = 0; i < validItems.length; i += CLIP_INFER_CHUNK_SIZE) {
    if (options?.shouldYield?.()) break;
    if (i > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (options?.shouldYield?.()) break;
    }
    const chunk = validItems.slice(i, i + CLIP_INFER_CHUNK_SIZE);
    const chunkVecs = await embedImages(
      runtime.processor,
      runtime.visionModel,
      chunk.map((v) => v.image)
    );
    vecs.push(...chunkVecs);
  }

  for (let i = 0; i < validItems.length && i < vecs.length; i++) {
    const qVec = vecs[i];
    const bestByLabel = new Map<string, { score: number; key: string }>();

    for (let r = 0; r < runtime.refs.length; r++) {
      const ref = runtime.refs[r];
      const rv = ref.vec;
      let dot = 0;
      const len = Math.min(qVec.length, rv.length);
      for (let k = 0; k < len; k++) {
        dot += qVec[k] * rv[k];
      }
      const prev = bestByLabel.get(ref.label);
      if (!prev || dot > prev.score) {
        bestByLabel.set(ref.label, { score: dot, key: ref.key });
      }
    }

    const ranked = Array.from(bestByLabel.entries()).sort((a, b) => b[1].score - a[1].score);
    if (ranked.length === 0) continue;

    const [topLabel, topMeta] = ranked[0];
    const secondScore = ranked[1]?.[1].score ?? 0;
    const margin = topMeta.score - secondScore;

    if ((topMeta.score >= 0.885 && margin >= 0.012) || topMeta.score >= 0.925) {
      out.set(validItems[i].hash, {
        label: topLabel,
        score: topMeta.score,
        margin,
        sourceKey: topMeta.key,
      });
    }
  }

  return out;
}
