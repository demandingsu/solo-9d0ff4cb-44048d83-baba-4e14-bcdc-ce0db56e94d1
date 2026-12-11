'use strict';

// 本地联排底图样例：完好图、各类损坏图与 96 MiB 联排图（运行时生成，不写入仓库）。
//
// 生成规则与排查页上传的底图一致：1 位未压缩 BMP，行按 4 字节对齐，
// 正/负高度、任意像素宽、黑白 / 白黑调色板均有覆盖。

const fs = require('fs');
const path = require('path');

const PALETTE_BLACK_ZERO = Buffer.from([
  0x00, 0x00, 0x00, 0x00, // 索引 0 = 黑
  0xff, 0xff, 0xff, 0x00, // 索引 1 = 白
]);
const PALETTE_WHITE_ZERO = Buffer.from([
  0xff, 0xff, 0xff, 0x00, // 索引 0 = 白
  0x00, 0x00, 0x00, 0x00, // 索引 1 = 黑
]);

function strideOf(width) {
  return Math.ceil(width / 32) * 4;
}

function paletteFor(blackIsZero) {
  return blackIsZero ? PALETTE_BLACK_ZERO : PALETTE_WHITE_ZERO;
}

/**
 * 生成联排 1 位 BMP 的图像数据（自上而下顺序），每张切片有可辨认的图案：
 * 顶部一条横杠、序号二进制编码点阵、若干竖线；同一切片在黑白反序调色板下像素索引取反。
 * @returns {Buffer[]} 自上而下的逐行数据（每行 stride 字节）
 */
function sheetRows(width, sliceHeight, slices, blackIsZero) {
  return generateRows(width, sliceHeight, slices, blackIsZero);
}

/** 为一组切片生成逐行图案（每张切片图案相同，序号以点阵方块的数目差体现，便于逐块生成）。 */
function patternRows(width, sliceHeight, blackIsZero) {
  return generateRows(width, sliceHeight, 1, blackIsZero);
}

function generateRows(width, sliceHeight, slices, blackIsZero) {
  const stride = strideOf(width);
  const rows = [];
  const h = sliceHeight;
  const margin = Math.max(1, Math.round(Math.min(width, h) * 0.08));
  for (let k = 0; k < slices; k += 1) {
    for (let y = 0; y < h; y += 1) {
      const row = Buffer.alloc(stride, blackIsZero ? 0xff : 0x00); // 背景：黑图上是白底，白图上是黑底
      const setPixel = (x, on) => {
        if (x < 0 || x >= width) return;
        // on 表示“黑”：黑白调色板下索引 0=黑；白黑调色板下索引 1=黑
        const index = blackIsZero ? (on ? 0 : 1) : (on ? 1 : 0);
        const mask = 0x80 >> (x & 7);
        if (index === 1) row[x >> 3] |= mask; else row[x >> 3] &= ~mask;
      };
      // 顶部横杠
      if (y >= margin && y < margin + 2) {
        for (let x = margin; x < width - margin; x += 1) setPixel(x, true);
      }      // 序号二进制编码：k 的每一位画一个方块（低位在左）
      const bits = Math.max(4, Math.ceil(Math.log2(Math.max(2, slices))));
      const cell = Math.max(1, Math.floor((width - margin * 2) / bits) - 2);
      const by = Math.floor(h / 2) - Math.floor(cell / 2);
      for (let b = 0; b < bits; b += 1) {
        if (((k >> b) & 1) === 0) continue;
        const bx = margin + b * (cell + 2);
        for (let y2 = by; y2 < by + cell && y2 < h - margin; y2 += 1) {
          for (let x2 = bx; x2 < bx + cell && x2 < width - margin; x2 += 1) setPixel(x2, true);
        }
      }
      // 底部斜向纹理，便于确认切片边界与方向
      if (h - margin * 2 - 2 > 0) {
        for (let x = margin; x < width - margin; x += 1) {
          const y3 = h - margin - (((x - margin) >> 3) % Math.max(1, h - margin * 2 - 2));
          if (y === y3) setPixel(x, true);
        }
      }
      rows.push(row);
    }
  }
  return rows;
}

/** 按 BMP 存放顺序（正高度=自下而上，负高度=自上而下）写图像数据。 */
function writeBmp(fp, { width, height, slices, sliceHeight, blackIsZero, bottomUp }) {
  const sliceCount = slices !== undefined ? slices : Math.floor(Math.abs(height) / (sliceHeight || 1));
  const absH = sliceHeight ? sliceCount * sliceHeight : Math.abs(height);
  const stride = strideOf(width);
  const imageBytes = stride * absH;
  const offBits = 14 + 40 + 8;
  const header = Buffer.alloc(offBits);
  header.write('BM', 0, 'latin1');
  header.writeUInt32LE(offBits + imageBytes, 2);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt32LE(offBits, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(bottomUp ? absH : -absH, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(1, 28);
  header.writeUInt32LE(0, 30);
  header.writeUInt32LE(imageBytes, 34);
  header.writeInt32LE(2835, 38);
  header.writeInt32LE(2835, 42);
  header.writeUInt32LE(2, 46);
  header.writeUInt32LE(2, 50);
  paletteFor(blackIsZero).copy(header, 54);

  const rows = sheetRows(width, sliceHeight || absH, sliceCount, blackIsZero);
  const fd = fs.openSync(fp, 'w');
  try {
    fs.writeSync(fd, header);
    if (bottomUp) {
      for (let k = sliceCount - 1; k >= 0; k -= 1) {
        for (let y = sliceHeight - 1; y >= 0; y -= 1) {
          fs.writeSync(fd, rows[k * sliceHeight + y]);
        }
      }
    } else {
      for (const row of rows) fs.writeSync(fd, row);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { width, height: absH, bytes: offBits + imageBytes };
}

/** 以流式方式生成 96 MiB 级的联排底图，避免在内存中拼出整张图。 */
async function writeLargeBmp(fp, { width, sliceHeight, sliceCount, blackIsZero, bottomUp }) {
  const stride = strideOf(width);
  const absH = sliceCount * sliceHeight;
  const imageBytes = stride * absH;
  const offBits = 14 + 40 + 8;
  const header = Buffer.alloc(offBits);
  header.write('BM', 0, 'latin1');
  header.writeUInt32LE(offBits + imageBytes, 2);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt32LE(offBits, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(bottomUp ? absH : -absH, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(1, 28);
  header.writeUInt32LE(0, 30);
  header.writeUInt32LE(imageBytes, 34);
  header.writeInt32LE(2835, 38);
  header.writeInt32LE(2835, 42);
  header.writeUInt32LE(2, 46);
  header.writeUInt32LE(2, 50);
  paletteFor(blackIsZero).copy(header, 54);

  // 每张切片图案相同：先生成一张切片（sliceHeight 行），再整块重复写入，
  // 避免在内存中拼出整张 96 MiB 图，也避免逐行分配带来的内存抖动。
  const rows = patternRows(width, sliceHeight, blackIsZero);
  const sliceBuf = Buffer.concat(rows);
  const fd = fs.openSync(fp, 'w');
  try {
    fs.writeSync(fd, header);
    for (let k = 0; k < sliceCount; k += 1) fs.writeSync(fd, sliceBuf);
  } finally {
    fs.closeSync(fd);
  }
  return { width, height: absH, bytes: offBits + imageBytes };
}

let cachedLarge = null;

// 4096px 宽、每张单签 512px 高、384 张 → 4096/8×512×384 = 96 MiB 图像数据。
// 切片数控制在每单 500 盒上限内，便于把 96 MiB 样图直接上传入队。
const LARGE96_SPEC = {
  width: 4096,
  sliceHeight: 512,
  sliceCount: 384,
  blackIsZero: true,
  bottomUp: true,
};

/**
 * 取一份 96 MiB 联排底图（首次调用时生成并缓存），
 * 返回 {path, width, height, bytes, sliceHeight, slices, bottomUp, blackIsZero}。
 */
async function ensureLarge96(dir) {
  if (cachedLarge && fs.existsSync(cachedLarge.path)) return cachedLarge;
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'sheet-96mib.bmp');
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 90 * 1024 * 1024) {
    const stat = fs.statSync(filePath);
    cachedLarge = {
      id: 'local-96mib',
      path: filePath,
      width: LARGE96_SPEC.width,
      height: LARGE96_SPEC.sliceHeight * LARGE96_SPEC.sliceCount,
      bytes: stat.size,
      sliceHeight: LARGE96_SPEC.sliceHeight,
      slices: LARGE96_SPEC.sliceCount,
      bottomUp: LARGE96_SPEC.bottomUp,
      blackIsZero: LARGE96_SPEC.blackIsZero,
    };
    return cachedLarge;
  }
  const info = await writeLargeBmp(filePath, LARGE96_SPEC);
  cachedLarge = {
    id: 'local-96mib',
    path: filePath,
    ...info,
    sliceHeight: LARGE96_SPEC.sliceHeight,
    slices: LARGE96_SPEC.sliceCount,
    bottomUp: LARGE96_SPEC.bottomUp,
    blackIsZero: LARGE96_SPEC.blackIsZero,
    bytes: fs.statSync(filePath).size,
  };
  return cachedLarge;
}

/**
 * 生成全部本地样例：完好图、各类损坏图与 96 MiB 联排图。
 * @param {string} dir 样例目录（会被清空重建）
 * @param {{includeLarge?:boolean}} [opts]
 */
async function ensureSamples(dir, opts = {}) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const samples = {};
  const add = (id, filename, name, description, expect, extra = {}) => {
    const filePath = path.join(dir, filename);
    samples[id] = { id, filename, path: filePath, name, description, expect, ...extra };
    return filePath;
  };

  // 1. 完好：正高度、黑白调色板、宽 13（行跨度 4 字节，含填充位）、8 张单签
  let fp = add('ok-basic', 'ok-basic-13x64.bmp', '完好联排（正高度·黑白）',
    '宽 13px × 8 张单签（每张高 8px），行跨度 4 字节，含行尾填充位；正数高度（自下而上）。',
    { ok: true }, { sliceHeight: 8, boxes: ['L-01', 'L-02', 'L-03', 'L-04', 'L-05', 'L-06', 'L-07', 'L-08'] });
  writeBmp(fp, { width: 13, sliceHeight: 8, slices: 8, blackIsZero: true, bottomUp: true });

  // 2. 完好：负高度、白黑调色板、宽 37（跨度 8 字节，未对齐）、6 张单签
  fp = add('ok-neg', 'ok-neg-37x60.bmp', '完好联排（负高度·白黑）',
    '宽 37px × 6 张单签（每张高 10px），负数高度（自上而下存储），调色板为白黑反序。',
    { ok: true }, { sliceHeight: 10, boxes: ['N-01', 'N-02', 'N-03', 'N-04', 'N-05', 'N-06'] });
  writeBmp(fp, { width: 37, sliceHeight: 10, slices: 6, blackIsZero: false, bottomUp: false });

  // 3. 完好：宽 1（跨度 4 字节）、5 张单签
  fp = add('ok-thin', 'ok-thin-1x30.bmp', '完好联排（宽 1px）',
    '宽 1px × 5 张单签（每张高 6px），行只占 1 位、其余为填充；用于验证枕宽处理。',
    { ok: true }, { sliceHeight: 6, boxes: ['T-1', 'T-2', 'T-3', 'T-4', 'T-5'] });
  writeBmp(fp, { width: 1, sliceHeight: 6, slices: 5, blackIsZero: true, bottomUp: true });

  // 4. 损坏：魔数错误（PNG 头）
  fp = add('bad-magic', 'bad-magic.bmp', '损坏：魔数错误',
    '文件头前 2 字节不是 “BM”（这里是一段 PNG 头），应按“BMP 魔数错误”拒绝且不入队。',
    { ok: false, code: 'MAGIC' }, { sliceHeight: 8, boxes: ['M-1', 'M-2'] });
  fs.writeFileSync(fp, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0x42),
  ]));

  // 5. 损坏：24 位未压缩（非 1 位）
  fp = add('bad-bitcount', 'bad-bitcount-24bit.bmp', '损坏：非 1 位',
    '24 位未压缩 BMP，应按“不是 1 位单色 BMP”拒绝且不入队。',
    { ok: false, code: 'BITCOUNT' }, { sliceHeight: 8, boxes: ['B-1', 'B-2'] });
  {
    const width = 4;
    const height = 16;
    const stride = Math.ceil(width * 3 / 4) * 4;
    const offBits = 54;
    const imageBytes = stride * height;
    const h = Buffer.alloc(offBits);
    h.write('BM', 0, 'latin1');
    h.writeUInt32LE(offBits + imageBytes, 2);
    h.writeUInt32LE(offBits, 10);
    h.writeUInt32LE(40, 14);
    h.writeInt32LE(width, 18);
    h.writeInt32LE(height, 22);
    h.writeUInt16LE(1, 26);
    h.writeUInt16LE(24, 28);
    h.writeUInt32LE(0, 30);
    h.writeUInt32LE(imageBytes, 34);
    fs.writeFileSync(fp, Buffer.concat([h, Buffer.alloc(imageBytes, 0x80)]));
  }

  // 6. 损坏：1 位但使用 RLE8 压缩
  fp = add('bad-compress', 'bad-compress-rle.bmp', '损坏：压缩位图',
    '1 位 BMP 但压缩方式为 RLE8（=1），应按“不支持压缩位图”拒绝且不入队。',
    { ok: false, code: 'COMPRESSION' }, { sliceHeight: 8, boxes: ['C-1', 'C-2'] });
  {
    const width = 8;
    const height = 16;
    const stride = strideOf(width);
    const offBits = 14 + 40 + 8;
    const imageBytes = stride * height;
    const h = Buffer.alloc(offBits);
    h.write('BM', 0, 'latin1');
    h.writeUInt32LE(offBits + imageBytes, 2);
    h.writeUInt32LE(offBits, 10);
    h.writeUInt32LE(40, 14);
    h.writeInt32LE(width, 18);
    h.writeInt32LE(height, 22);
    h.writeUInt16LE(1, 26);
    h.writeUInt16LE(1, 28);
    h.writeUInt32LE(1, 30); // RLE8
    h.writeUInt32LE(imageBytes, 34);
    PALETTE_BLACK_ZERO.copy(h, 54);
    fs.writeFileSync(fp, Buffer.concat([h, Buffer.alloc(imageBytes, 0xaa)]));
  }

  // 7. 损坏：像素数据偏移越界（指向文件尾之外）
  fp = add('bad-offset', 'bad-offset.bmp', '损坏：偏移越界',
    '文件头登记的像素数据偏移大于文件长度，应按“偏移越界”拒绝且不入队。',
    { ok: false, code: 'OFFSET' }, { sliceHeight: 8, boxes: ['O-1', 'O-2'] });
  {
    const width = 8;
    const height = 16;
    const stride = strideOf(width);
    const offBits = 14 + 40 + 8;
    const imageBytes = stride * height;
    const h = Buffer.alloc(offBits);
    h.write('BM', 0, 'latin1');
    h.writeUInt32LE(offBits + imageBytes, 2);
    h.writeUInt32LE(offBits + imageBytes + 100, 10); // 偏移越界
    h.writeUInt32LE(40, 14);
    h.writeInt32LE(width, 18);
    h.writeInt32LE(height, 22);
    h.writeUInt16LE(1, 26);
    h.writeUInt16LE(1, 28);
    h.writeUInt32LE(0, 30);
    h.writeUInt32LE(imageBytes, 34);
    PALETTE_BLACK_ZERO.copy(h, 54);
    fs.writeFileSync(fp, Buffer.concat([h, Buffer.alloc(imageBytes, 0xaa)]));
  }

  // 8. 损坏：尺寸越界（宽度为负）
  fp = add('bad-width', 'bad-width-negative.bmp', '损坏：尺寸越界',
    '位图宽度为负数，应按“图像宽度无效 / 尺寸越界”拒绝且不入队。',
    { ok: false, code: 'WIDTH' }, { sliceHeight: 8, boxes: ['W-1', 'W-2'] });
  writeBmp(fp, { width: 8, sliceHeight: 8, slices: 2, blackIsZero: true, bottomUp: true });
  {
    const b = fs.readFileSync(fp);
    b.writeInt32LE(-8, 18);
    fs.writeFileSync(fp, b);
  }

  // 9. 损坏：流截断（声明 16 张的数据，实际只写了一半）
  fp = add('bad-truncated', 'bad-truncated.bmp', '损坏：流截断',
    '文件头声明完整的像素数据，但文件在一半处被截断，应按“数据流截断”拒绝且不入队。',
    { ok: false, code: 'TRUNCATED' }, { sliceHeight: 8, boxes: ['X-1', 'X-2', 'X-3', 'X-4'] });
  writeBmp(fp, { width: 24, sliceHeight: 8, slices: 16, blackIsZero: true, bottomUp: true });
  {
    const b = fs.readFileSync(fp);
    fs.writeFileSync(fp, b.subarray(0, Math.floor(b.length / 2)));
  }

  // 10. 损坏：总高与单签高度/盒数不符（8 张图配 3 个盒号）
  fp = add('bad-geometry', 'bad-geometry-mismatch.bmp', '损坏：总高不符',
    '底图 8 张单签，但提交 3 个盒号（或单签高度除不尽总高），应按“总高不符”拒绝且不入队。',
    { ok: false, code: 'GEOMETRY' }, { sliceHeight: 8, boxes: ['G-1', 'G-2', 'G-3'] });
  writeBmp(fp, { width: 24, sliceHeight: 8, slices: 8, blackIsZero: true, bottomUp: true });

  // 11. 96 MiB 联排图（运行时生成，样例页可按需载入）
  const largePixels = LARGE96_SPEC.width * LARGE96_SPEC.sliceHeight * LARGE96_SPEC.sliceCount;
  samples.large96 = {
    id: 'large-96mib',
    filename: 'sheet-96mib.bmp',
    name: '96 MiB 联排大图',
    description: `约 96 MiB 的 1 位未压缩联排底图（宽 ${LARGE96_SPEC.width}px × ${LARGE96_SPEC.sliceCount} 张单签，每张高 ${LARGE96_SPEC.sliceHeight}px）；需要时由服务端生成。`,
    expect: { ok: true },
    sliceHeight: LARGE96_SPEC.sliceHeight,
    slices: LARGE96_SPEC.sliceCount,
    bytesHint: LARGE96_SPEC.width / 8 * LARGE96_SPEC.sliceHeight * LARGE96_SPEC.sliceCount,
    pixels: largePixels,
    boxes: Array.from({ length: LARGE96_SPEC.sliceCount }, (_, i) => `L-${String(i + 1).padStart(3, '0')}`),
    large: true,
  };

  return samples;
}

function sampleDir(root) {
  return path.join(root, 'samples');
}

module.exports = { ensureSamples, ensureLarge96, sampleDir, writeBmp, sheetRows, strideOf, LARGE96_SPEC };
