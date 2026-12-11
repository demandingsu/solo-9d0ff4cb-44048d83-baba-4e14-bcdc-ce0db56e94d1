'use strict';

// 联排盒签底图：1 位、未压缩 BMP 的校验、按单签高度切片与整单拼图导出（零依赖，流式）。
//
// 支持：
// - 正数（自下而上，BMP 常规）与负数（自上而下）高度；
// - 任意像素宽（行按 4 字节对齐，行跨度可能大于图像宽度）；
// - 黑白 / 白黑调色板（1 位索引图的前两种颜色次序任意）。
// 拼接导出统一写正数高度（自下而上）的 1 位未压缩 BMP，逐像素复制 1 位图案。
//
// 校验失败的图片不入队：`parseBmpHeader` 抛出的错误带中文原因（体检接口与提交接口共用）。

const FILE_HEADER_SIZE = 14;
const INFO_HEADER_MIN = 40;
// 96 MiB 的 1 位 BMP 约有 8 亿像素；这里留出余量，另由上传字节上限兜底。
const MAX_PIXELS = 1 << 30; // 单图 10.7 亿像素上限，防止尺寸畸形的文件
const MAX_WIDTH = 65535;
const MAX_HEIGHT = 1 << 24;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_OUTPUT_PIXELS = 1 << 30; // 拼接后总像素上限（出签数 ≤ 切片数，输出不会大于底图）

class BmpValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BmpValidationError';
    this.code = code;
    this.status = 400;
  }
}

const fail = (code, message) => { throw new BmpValidationError(code, message); };

function pngLike(buf) {
  return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

function jpegLike(buf) {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/** 依据文件头魔数判断格式（用于在魔数错误时给出具体原因）。 */
function detectFormat(head) {
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'bmp';
  if (pngLike(head)) return 'png';
  if (jpegLike(head)) return 'jpeg';
  if (head.length >= 6 && head.toString('latin1', 0, 6) === 'GIF89a') return 'gif';
  if (head.length >= 6 && head.toString('latin1', 0, 6) === 'GIF87a') return 'gif';
  if (head.length >= 4 && head.readUInt32BE(0) === 0x504b0304) return 'zip';
  if (head.length >= 4 && head.readUInt32LE(0) === 0x504b0304) return 'zip';
  const n = Math.min(head.length, 64);
  let printable = 0;
  for (let i = 0; i < n; i += 1) if (head[i] >= 0x20 && head[i] <= 0x7e) printable += 1;
  if (n > 0 && printable / n > 0.9) return 'text';
  return 'unknown';
}

const FORMAT_HINT = {
  png: '这是 PNG 图片',
  jpeg: '这是 JPEG 图片',
  gif: '这是 GIF 图片',
  zip: '这是压缩包',
  text: '这看起来是文本文件',
  unknown: '无法识别的文件类型',
};

/** 读取文件头并给出魔数判定结果（不做完整校验）。 */
function inspectMagic(head) {
  if (head.length === 0) return { ok: false, message: '文件为空，未收到任何字节' };
  if (head.length < 2) return { ok: false, message: '文件过短：不足 2 字节，缺少 BMP 魔数 “BM”' };
  if (head[0] !== 0x42 || head[1] !== 0x4d) {
    const format = detectFormat(head);
    return {
      ok: false,
      format,
      message: `BMP 魔数错误：文件头前 2 字节应为 “BM”，实际为 0x${head[0].toString(16).padStart(2, '0')} 0x${head[1].toString(16).padStart(2, '0')}` +
        `（${FORMAT_HINT[format] || '文件类型未知'}）`,
    };
  }
  return { ok: true, format: 'bmp' };
}

/**
 * 解析并校验 BMP 文件头，返回几何信息。
 * @param {Buffer} buf 文件开头若干字节（至少 54 字节，infoHeader >= 40 时）
 * @param {{fileSize?:number}} [opts] 文件实际字节数（用于长度校验；缺省用头部 declared 值）
 * @returns {{width:number,height:number,absHeight:number,bottomUp:boolean,bitCount:number,compression:number,
 *   palette:number,offBits:number,rowStride:number,imageBytes:number,pixelBytes:number,
 *   blackIsZero:boolean,colorCount:number}}
 */
function parseBmpHeader(buf, opts = {}) {
  if (!Buffer.isBuffer(buf)) fail('BAD_INPUT', '未提供文件内容');
  if (buf.length < 2) fail('MAGIC', '文件过短：不足 2 字节，缺少 BMP 魔数 “BM”');
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) {
    const info = inspectMagic(buf);
    fail('MAGIC', info.message);
  }
  if (buf.length < FILE_HEADER_SIZE + 4) fail('TRUNCATED', '文件头不完整：读取文件头时数据流过短');

  const declaredSize = buf.readUInt32LE(2);
  const offBits = buf.readUInt32LE(10);
  const headerSize = buf.readUInt32LE(14);
  if (headerSize < INFO_HEADER_MIN) {
    fail('HEADER', `位图信息头长度 ${headerSize} 字节，小于 40，不是标准 BMP 信息头`);
  }
  if (buf.length < FILE_HEADER_SIZE + headerSize) fail('TRUNCATED', '文件头不完整：位图信息头被截断');
  if (headerSize !== INFO_HEADER_MIN && headerSize !== 52 && headerSize !== 56 && headerSize !== 108 && headerSize !== 124) {
    fail('HEADER', `位图信息头长度 ${headerSize} 字节无效（应为 40 / 52 / 56 / 108 / 124）`);
  }

  const width = buf.readInt32LE(18);
  const rawHeight = buf.readInt32LE(22);
  const planes = buf.readUInt16LE(26);
  const bitCount = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);

  if (planes !== 1) fail('PLANES', `颜色平面数应为 1，实际为 ${planes}`);
  if (width <= 0) fail('WIDTH', `图像宽度无效：${width}（必须为正数）`);
  if (rawHeight === 0) fail('HEIGHT', '图像高度为 0');
  if (bitCount !== 1) {
    fail('BITCOUNT', `不是 1 位单色 BMP（实际为 ${bitCount} 位；本功能只接受 1 位未压缩位图）`);
  }
  if (compression !== 0) {
    const names = { 1: 'RLE8', 2: 'RLE4', 3: 'BITFIELDS', 4: 'JPEG', 5: 'PNG', 6: 'ALPHABITFIELDS' };
    fail('COMPRESSION', `不支持压缩位图（压缩方式=${compression}${names[compression] ? '，' + names[compression] : ''}；只接受未压缩 BI_RGB）`);
  }

  const absHeight = Math.abs(rawHeight);
  // 先做尺寸的廉价合理性检查（按有效像素位数估算），避免畸形尺寸导致后续乘法溢出
  if (width > MAX_WIDTH || absHeight > MAX_HEIGHT) {
    fail('DIMENSION', `尺寸越界：${width} × ${absHeight} 超过单边上限（宽 ≤ ${MAX_WIDTH}、高 ≤ ${MAX_HEIGHT}）`);
  }
  if (absHeight * width > MAX_PIXELS) {
    fail('DIMENSION', `图像尺寸过大：${width} × ${absHeight} 超过单图 ${MAX_PIXELS} 像素上限`);
  }

  const colorsUsed = headerSize >= 36 ? buf.readUInt32LE(46) : 0;
  const colorCount = colorsUsed > 0 ? colorsUsed : 2;
  if (colorCount < 2) fail('PALETTE', `1 位图的调色板至少有 2 个颜色，当前登记为 ${colorCount}`);
  const paletteBytes = colorCount * 4;
  const minOffBits = FILE_HEADER_SIZE + headerSize + paletteBytes;
  if (offBits < minOffBits) {
    fail('OFFSET', `像素数据偏移 ${offBits} 字节小于文件头 + 调色板所需 ${minOffBits} 字节`);
  }

  const rowStride = Math.ceil(width / 32) * 4;
  const imageBytes = rowStride * absHeight;
  const fileSize = opts.fileSize !== undefined ? opts.fileSize : declaredSize;
  if (fileSize > 0 && offBits > fileSize) {
    fail('OFFSET', `像素数据偏移越界：文件头登记像素数据从第 ${offBits} 字节开始，但文件只有 ${fileSize} 字节`);
  }
  if (declaredSize !== 0 && fileSize < declaredSize) {
    fail('TRUNCATED', `数据流截断：文件头声明 ${declaredSize} 字节，实际只有 ${fileSize} 字节`);
  }
  if (offBits + imageBytes > fileSize) {
    fail('TRUNCATED', `数据流截断：像素数据需要 ${imageBytes} 字节（偏移 ${offBits}），` +
      `当前仅 ${Math.max(0, fileSize - offBits)} 字节可读`);
  }
  if (imageBytes > MAX_OUTPUT_BYTES) {
    fail('DIMENSION', `图像数据过大：${imageBytes} 字节超过 ${MAX_OUTPUT_BYTES} 字节上限`);
  }

  // 调色板：1 位图 0/1 两个索引对应的颜色决定黑白次序。
  let blackIsZero = true;
  const paletteStart = FILE_HEADER_SIZE + headerSize;
  if (buf.length >= paletteStart + 8) {
    const first = paletteColor(buf, paletteStart);
    const second = paletteColor(buf, paletteStart + 4);
    blackIsZero = luminance(first) <= luminance(second);
  }

  return {
    width,
    height: rawHeight,
    absHeight,
    bottomUp: rawHeight > 0,
    bitCount,
    compression,
    palette: colorCount,
    offBits,
    rowStride,
    imageBytes,
    pixelBytes: rowStride * absHeight,
    blackIsZero,
    colorCount,
    headerSize,
    imageSizeField: headerSize >= 20 ? buf.readUInt32LE(34) : 0,
  };
}

function paletteColor(buf, at) {
  const b = buf[at];
  const g = buf[at + 1];
  const r = buf[at + 2];
  return { r, g, b, l: 0.299 * r + 0.587 * g + 0.114 * b };
}

function luminance(c) {
  return c.l;
}

/** 只凭文件头判断是否 1 位未压缩（不做长度/尺寸校验）。 */
function looksOneBitUncompressed(buf) {
  if (buf.length < 34 || buf[0] !== 0x42 || buf[1] !== 0x4d) return false;
  const headerSize = buf.readUInt32LE(14);
  if (headerSize < INFO_HEADER_MIN || buf.length < 30) return false;
  return buf.readUInt16LE(28) === 1 && buf.readUInt32LE(30) === 0;
}

/** 依据已校验的头信息判断给定总高度是否合理（入队时的几何预检）。 */
function checkGeometry(geometry, sliceHeight) {
  const slices = Math.ceil(geometry.absHeight / sliceHeight);
  const outHeight = slices * sliceHeight;
  if (outHeight * geometry.width > MAX_OUTPUT_PIXELS) {
    fail('DIMENSION', `按单签高度 ${sliceHeight}px 展开后为 ${geometry.width} × ${outHeight}，超过导出上限`);
  }
  return { slices, outHeight, paddingPx: outHeight - geometry.absHeight };
}

module.exports = {
  BmpValidationError,
  FILE_HEADER_SIZE,
  INFO_HEADER_MIN,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_PIXELS,
  MAX_PIXELS,
  parseBmpHeader,
  inspectMagic,
  looksOneBitUncompressed,
  detectFormat,
  checkGeometry,
};
