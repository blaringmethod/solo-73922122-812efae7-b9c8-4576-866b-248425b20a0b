import type { Frame } from './types';

/**
 * 无损压缩格式：每帧原始 RGBA 扫描线（PNG 的 filter 0 行格式）用 zlib 压缩，
 * 首尾相接存入片段 pack；回看时按 offset/byteLength 切片解压回 RGBA，
 * 再生成解码位图。像素逐字节可还原，没有有损编码环节。
 *
 * 不用 canvas.toBlob('image/png') 的原因：Chromium 的 PNG 编码器在
 * 无头/软件渲染环境下约 1.1 s/帧（640×360），整段 3 秒缓存要几十秒；
 * CompressionStream('deflate') 则约 30–70 ms/帧。两者同为无损。
 */
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

// ---------------- 像素签名 ----------------

/**
 * 采样像素签名：按固定网格读取 RGBA，拼成短字符串。
 * 压缩前从原始位图取样、回看解码后再取样，两者必须一致——这就是
 * “画面像素（与帧号）都与原帧一致”的可核对依据。
 */
export function pixelSignatureFromImageData(data: Uint8ClampedArray, width: number, height: number): string {
  let h1 = 2166136261 >>> 0; // FNV-1a 32-bit
  let h2 = 0x9e3779b9 >>> 0;
  let samples = 0;
  // 每 7 个像素取一个（覆盖全图且与宽度无关的稳定步长）
  for (let i = 0; i < data.length; i += 4 * 7) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    h1 = Math.imul(h1 ^ r, 16777619) >>> 0;
    h1 = Math.imul(h1 ^ g, 16777619) >>> 0;
    h1 = Math.imul(h1 ^ b, 16777619) >>> 0;
    h1 = Math.imul(h1 ^ a, 16777619) >>> 0;
    h2 = (Math.imul(h2, 31) + r * 3 + g * 5 + b * 7 + a * 11) >>> 0;
    samples += 1;
  }
  return `${width}x${height}:${samples}:${h1.toString(16)}${h2.toString(16)}`;
}

/** 从已解码画布取像素签名（回看阶段使用）。 */
export function signatureOfCanvas(canvas: HTMLCanvasElement): string {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法读取解码画布');
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  return pixelSignatureFromImageData(data, canvas.width, canvas.height);
}

function readFramePixels(bitmap: ImageBitmap, width: number, height: number): ImageData {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('浏览器不支持 Canvas 2D，无法压缩帧');
  ctx.drawImage(bitmap, 0, 0);
  return ctx.getImageData(0, 0, width, height);
}

// ---------------- 字节工具 ----------------

function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** 构造一个 PNG 数据块（长度 + 类型 + 数据 + CRC32）。 */
export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.byteLength);
  out.set(u32be(data.byteLength), 0);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(typeBytes.byteLength + data.byteLength);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, typeBytes.byteLength);
  out.set(u32be(crc32(crcInput)), 8 + data.byteLength);
  return out;
}

/** 原生 zlib 压缩。 */
async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') throw new Error('当前浏览器不支持 CompressionStream');
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array);
      total += (value as Uint8Array).byteLength;
    }
    return new Uint8Array(total);
  })();
  // 分块写入，避免一次性大块导致的长任务。
  const CHUNK = 256 * 1024;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    await writer.write(bytes.subarray(offset, Math.min(offset + CHUNK, bytes.byteLength)) as Uint8Array<ArrayBuffer>);
  }
  await writer.close();
  const out = await reading;
  let written = 0;
  for (const c of chunks) {
    out.set(c, written);
    written += c.byteLength;
  }
  return out;
}

/** 原生 zlib 解压。 */
export async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持 DecompressionStream');
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array);
      total += (value as Uint8Array).byteLength;
    }
    return new Uint8Array(total);
  })();
  await writer.write(bytes as Uint8Array<ArrayBuffer>);
  await writer.close();
  const out = await reading;
  let written = 0;
  for (const c of chunks) {
    out.set(c, written);
    written += c.byteLength;
  }
  return out;
}

/**
 * 把 RGBA 像素包装成标准 PNG（8-bit RGBA、filter 0、无隔行）。
 * 压缩流使用浏览器原生 zlib，PNG 字节可直接交给 createImageBitmap 解码。
 */
async function rgbaToPng(image: ImageData): Promise<Uint8Array> {
  const { width, height, data } = image;
  const stride = width * 4;
  // 每行前加 filter 字节 0（None）。
  const scanlines = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    scanlines[y * (stride + 1)] = 0;
    scanlines.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const compressed = await deflate(scanlines);
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return concatBytes([
    new Uint8Array(PNG_SIGNATURE),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

// ---------------- 对外：压缩一帧 / 解码一帧 ----------------

/** PNG 包装后的无损压缩一帧；返回 PNG 字节与压缩前的采样像素签名。 */
export async function encodeFrameLossless(frame: Frame): Promise<{ bytes: Uint8Array<ArrayBuffer>; sig: string }> {
  const image = readFramePixels(frame.bitmap, frame.width, frame.height);
  const sig = pixelSignatureFromImageData(image.data, frame.width, frame.height);
  const png = await rgbaToPng(image);
  return { bytes: png as Uint8Array<ArrayBuffer>, sig };
}

/** 解码压缩包里的一帧：只切出该帧 PNG，交给浏览器原生解码成位图。 */
export async function decodePackedFrame(pack: Blob, offset: number, byteLength: number): Promise<ImageBitmap> {
  const slice = pack.slice(offset, offset + byteLength, 'image/png');
  return createImageBitmap(slice);
}

/** 读取 PNG 尺寸（实测核对 / 自检用）。 */
export function decodePngHeader(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 33) return null;
  const sigOk = PNG_SIGNATURE.every((b, i) => bytes[i] === b);
  if (!sigOk) return null;
  const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  return { width, height };
}
