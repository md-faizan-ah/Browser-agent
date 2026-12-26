import zlib from 'zlib';

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngBuffer(png: Buffer): DecodedPng | null {
  if (!png || png.length < 33) return null;
  // Verify PNG signature
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (png[i] !== sig[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  let pos = 8;
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > png.length) break;

    if (type === 'IHDR' && len >= 13) {
      width = png.readUInt32BE(dataStart);
      height = png.readUInt32BE(dataStart + 4);
      bitDepth = png[dataStart + 8];
      colorType = png[dataStart + 9];
      const interlace = png[dataStart + 12];
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
        return null;
      }
    } else if (type === 'IDAT') {
      idatChunks.push(png.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  if (!width || !height || idatChunks.length === 0) return null;

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];

    for (let i = 0; i < stride; i++) {
      const xByte = raw[rowStart + 1 + i];
      const a = i >= bpp ? currRow[i - bpp] : 0;
      const b = prevRow[i];
      const c = i >= bpp ? prevRow[i - bpp] : 0;

      let recon = xByte;
      if (filter === 1) {
        recon = (xByte + a) & 0xff;
      } else if (filter === 2) {
        recon = (xByte + b) & 0xff;
      } else if (filter === 3) {
        recon = (xByte + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        recon = (xByte + paethPredictor(a, b, c)) & 0xff;
      }
      currRow[i] = recon;
    }

    const outBase = y * width * 4;
    if (bpp === 4) {
      rgba.set(currRow, outBase);
    } else {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = outBase + x * 4;
        rgba[d] = currRow[s];
        rgba[d + 1] = currRow[s + 1];
        rgba[d + 2] = currRow[s + 2];
        rgba[d + 3] = 255;
      }
    }
    prevRow.set(currRow);
  }

  return { width, height, rgba };
}

function makeChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeRgbaPngBuffer(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const outStart = y * (stride + 1);
    raw[outStart] = 0; // filter None
    const srcStart = y * stride;
    raw.set(rgba.subarray(srcStart, srcStart + stride), outStart + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlib.deflateSync(raw, { level: 3 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function computePngPixelDiff(
  beforeBuf: Buffer | null | undefined,
  afterBuf: Buffer | null | undefined
): { diffRatio: number; changedPixels: number; totalSampled: number } {
  if (!beforeBuf || !afterBuf) {
    return { diffRatio: 0, changedPixels: 0, totalSampled: 0 };
  }
  if (beforeBuf.equals(afterBuf)) {
    return { diffRatio: 0, changedPixels: 0, totalSampled: 1 };
  }
  const a = decodePngBuffer(beforeBuf);
  const b = decodePngBuffer(afterBuf);
  if (!a || !b || a.width !== b.width || a.height !== b.height) {
    // Dimension mismatch itself implies layout/pixel difference
    return { diffRatio: a && b ? 0.05 : 0, changedPixels: 0, totalSampled: 0 };
  }

  const w = a.width;
  const h = a.height;
  const step = w * h > 90000 ? 2 : 1;
  let changed = 0;
  let sampled = 0;

  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      sampled++;
      const idx = (y * w + x) * 4;
      const dr = Math.abs(a.rgba[idx] - b.rgba[idx]);
      const dg = Math.abs(a.rgba[idx + 1] - b.rgba[idx + 1]);
      const db = Math.abs(a.rgba[idx + 2] - b.rgba[idx + 2]);
      if (dr + dg + db > 24) {
        changed++;
      }
    }
  }

  return {
    diffRatio: sampled > 0 ? changed / sampled : 0,
    changedPixels: changed,
    totalSampled: sampled,
  };
}

// 3x5 tiny crisp pixel font for numeric coordinate labels
const FONT_3X5: Record<string, number[]> = {
  '0': [0b111, 0b101, 0b101, 0b101, 0b111],
  '1': [0b010, 0b110, 0b010, 0b010, 0b111],
  '2': [0b111, 0b001, 0b111, 0b100, 0b111],
  '3': [0b111, 0b001, 0b111, 0b001, 0b111],
  '4': [0b101, 0b101, 0b111, 0b001, 0b001],
  '5': [0b111, 0b100, 0b111, 0b001, 0b111],
  '6': [0b111, 0b100, 0b111, 0b101, 0b111],
  '7': [0b111, 0b001, 0b001, 0b010, 0b010],
  '8': [0b111, 0b101, 0b111, 0b101, 0b111],
  '9': [0b111, 0b101, 0b111, 0b001, 0b111],
  '-': [0b000, 0b000, 0b111, 0b000, 0b000],
};

function blendPixel(
  buf: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number
) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const idx = (y * w + x) * 4;
  const inv = 1 - alpha;
  buf[idx] = Math.round(buf[idx] * inv + r * alpha);
  buf[idx + 1] = Math.round(buf[idx + 1] * inv + g * alpha);
  buf[idx + 2] = Math.round(buf[idx + 2] * inv + b * alpha);
  buf[idx + 3] = 255;
}

function drawLabelPill(
  buf: Uint8Array,
  w: number,
  h: number,
  px: number,
  py: number,
  text: string
) {
  const charW = 4;
  const pillW = text.length * charW + 4;
  const pillH = 9;
  for (let dy = 0; dy < pillH; dy++) {
    for (let dx = 0; dx < pillW; dx++) {
      blendPixel(buf, w, h, px + dx, py + dy, 15, 23, 42, 0.85);
    }
  }
  for (let c = 0; c < text.length; c++) {
    const glyph = FONT_3X5[text[c]];
    if (!glyph) continue;
    for (let row = 0; row < 5; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 3; col++) {
        if ((bits >> (2 - col)) & 1) {
          blendPixel(buf, w, h, px + 2 + c * charW + col, py + 2 + row, 56, 189, 248, 1);
        }
      }
    }
  }
}

export function renderZoomGridPngDataUrl(
  cropPng: Buffer,
  opts: { clipX: number; clipY: number; targetX: number; targetY: number; scale?: number }
): string {
  const decoded = decodePngBuffer(cropPng);
  if (!decoded) {
    return `data:image/png;base64,${cropPng.toString('base64')}`;
  }

  const scale = Math.max(1, Math.min(3, Math.round(opts.scale ?? 2)));
  const outW = decoded.width * scale;
  const outH = decoded.height * scale;
  const out = new Uint8Array(outW * outH * 4);

  // Crisp nearest-neighbor upscale so text/lines stay sharp
  for (let y = 0; y < decoded.height; y++) {
    for (let x = 0; x < decoded.width; x++) {
      const src = (y * decoded.width + x) * 4;
      const r = decoded.rgba[src];
      const g = decoded.rgba[src + 1];
      const b = decoded.rgba[src + 2];
      const a = decoded.rgba[src + 3];
      for (let sy = 0; sy < scale; sy++) {
        const dy = y * scale + sy;
        for (let sx = 0; sx < scale; sx++) {
          const dx = x * scale + sx;
          const dst = (dy * outW + dx) * 4;
          out[dst] = r;
          out[dst + 1] = g;
          out[dst + 2] = b;
          out[dst + 3] = a;
        }
      }
    }
  }

  // Draw 20px-spaced grid lines in true 1280x800 viewport coordinates
  const firstGridX = Math.ceil(opts.clipX / 20) * 20;
  for (let vx = firstGridX; vx < opts.clipX + decoded.width; vx += 20) {
    const lx = (vx - opts.clipX) * scale;
    const isMajor = vx % 100 === 0;
    for (let y = 0; y < outH; y++) {
      blendPixel(out, outW, outH, lx, y, isMajor ? 14 : 56, isMajor ? 165 : 189, 248, isMajor ? 0.55 : 0.28);
    }
    if (lx + 22 < outW && vx % 40 === 0) {
      drawLabelPill(out, outW, outH, lx + 2, 2, String(vx));
    }
  }

  const firstGridY = Math.ceil(opts.clipY / 20) * 20;
  for (let vy = firstGridY; vy < opts.clipY + decoded.height; vy += 20) {
    const ly = (vy - opts.clipY) * scale;
    const isMajor = vy % 100 === 0;
    for (let x = 0; x < outW; x++) {
      blendPixel(out, outW, outH, x, ly, isMajor ? 14 : 56, isMajor ? 165 : 189, 248, isMajor ? 0.55 : 0.28);
    }
    if (ly + 12 < outH && vy % 40 === 0) {
      drawLabelPill(out, outW, outH, 2, ly + 2, String(vy));
    }
  }

  // Subtle red crosshair at requested center (targetX, targetY)
  const cx = Math.round((opts.targetX - opts.clipX) * scale);
  const cy = Math.round((opts.targetY - opts.clipY) * scale);
  for (let d = -12; d <= 12; d++) {
    blendPixel(out, outW, outH, cx + d, cy, 239, 68, 68, 0.9);
    blendPixel(out, outW, outH, cx, cy + d, 239, 68, 68, 0.9);
  }

  const finalPng = encodeRgbaPngBuffer(outW, outH, out);
  return `data:image/png;base64,${finalPng.toString('base64')}`;
}
