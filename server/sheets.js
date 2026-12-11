'use strict';

// 联排底图存储、切片入队与整单拼图导出。
//
// 一张“联排底图”（1 位未压缩 BMP）按单签高度自上而下展开为若干切片，
// 与提交盒号（去重前）一一对应；同一单内重复盒号只保留首次出现及其切片。
// 出签后，按出签顺序自上而下把已完成盒签的切片拼成同宽、1 位、未压缩 BMP。
//
// 导出时在请求开始瞬间快照切片清单并打开底层文件句柄：
// 下载过程中继续出签、取消订单或清空队列（删除文件）都不会影响当次输出。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseBmpHeader, checkGeometry, MAX_OUTPUT_PIXELS } = require('./bmp');
const { createGcThrottle } = require('./mem');

const CHUNK_BYTES = 1024 * 1024; // 逐块读写，控制峰值内存

class SheetError extends Error {
  constructor(status, message, code = 'SHEET') {
    super(message);
    this.name = 'SheetError';
    this.status = status;
    this.code = code;
  }
}

function readFd(fd, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    let done = 0;
    const step = () => {
      fs.read(fd, buffer, offset + done, length - done, position + done, (err, bytesRead) => {
        if (err) {
          reject(err);
          return;
        }
        if (bytesRead === 0) {
          reject(new SheetError(409, '底图文件在下载过程中变得不完整，当次输出中止'));
          return;
        }
        done += bytesRead;
        if (done >= length) resolve(done);
        else step();
      });
    };
    step();
  });
}

function safeName(name) {
  return String(name || 'sheet.bmp').replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 120) || 'sheet.bmp';
}

class SheetStore {
  constructor(dir) {
    this.dir = dir;
    this.sheets = new Map();
    this.seq = 0;
    fs.mkdirSync(dir, { recursive: true });
    try {
      this.tmpDir = path.join(dir, '.tmp');
      fs.mkdirSync(this.tmpDir, { recursive: true });
    } catch {
      this.tmpDir = dir;
    }
  }

  tempPath() {
    return path.join(this.tmpDir, `upload-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.part`);
  }

  /**
   * 校验并登记一张已写入临时文件的联排底图。
   * @param {{tempPath:string, filename:string, fileSize:number, sliceHeight:number, rawBoxCount:number, header:Buffer}} p
   */
  registerUpload(p) {
    const { tempPath, filename, fileSize, sliceHeight, rawBoxCount } = p;
    const head = p.header || Buffer.alloc(0);
    const geometry = parseBmpHeader(head, { fileSize });

    if (!Number.isInteger(sliceHeight) || sliceHeight < 1) {
      throw new SheetError(400, '单签高度无效：请填写正整数像素值');
    }
    if (sliceHeight > geometry.absHeight) {
      throw new SheetError(400, `单签高度 ${sliceHeight}px 大于底图总高 ${geometry.absHeight}px，总高不符`);
    }
    if (geometry.absHeight % sliceHeight !== 0) {
      throw new SheetError(
        400,
        `总高不符：底图总高 ${geometry.absHeight}px 不是单签高度 ${sliceHeight}px 的整数倍（余 ${geometry.absHeight % sliceHeight}px）`,
      );
    }
    const slices = geometry.absHeight / sliceHeight;
    if (slices !== rawBoxCount) {
      throw new SheetError(
        400,
        `总高不符：按单签高度 ${sliceHeight}px 展开得到 ${slices} 张切片，与去重前的 ${rawBoxCount} 个盒号不符`,
      );
    }
    const geom = checkGeometry(geometry, sliceHeight);
    if (geom.outHeight > geometry.absHeight) {
      // 理论上不会发生（总高已对齐），保留保险
      throw new SheetError(400, '总高不符：切片展开后超出底图范围');
    }
    if (geometry.width * geometry.absHeight > MAX_OUTPUT_PIXELS) {
      throw new SheetError(400, '尺寸越界：拼接后的图像超过导出上限');
    }

    const id = `SH${++this.seq}-${crypto.randomBytes(3).toString('hex')}`;
    const finalPath = path.join(this.dir, `${id}.bmp`);
    try {
      fs.renameSync(tempPath, finalPath);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.copyFileSync(tempPath, finalPath);
      fs.unlinkSync(tempPath);
    }

    const sheet = {
      id,
      filePath: finalPath,
      originalName: safeName(filename),
      bytes: fileSize,
      width: geometry.width,
      height: geometry.absHeight,
      rawHeight: geometry.height,
      bottomUp: geometry.bottomUp,
      bitCount: geometry.bitCount,
      compression: geometry.compression,
      offBits: geometry.offBits,
      rowStride: geometry.rowStride,
      imageBytes: geometry.imageBytes,
      blackIsZero: geometry.blackIsZero,
      colorCount: geometry.colorCount,
      sliceHeight,
      slices,
      uploadedAt: Date.now(),
    };
    this.sheets.set(id, sheet);
    return sheet;
  }

  get(id) {
    return this.sheets.get(id) || null;
  }

  get size() {
    return this.sheets.size;
  }

  /** 清空所有底图文件（不重启进程）。 */
  clear() {
    for (const s of this.sheets.values()) {
      try { fs.unlinkSync(s.filePath); } catch { /* already gone */ }
    }
    this.sheets.clear();
  }

  serialize(sheet) {
    if (!sheet) return null;
    return {
      id: sheet.id,
      originalName: sheet.originalName,
      bytes: sheet.bytes,
      width: sheet.width,
      height: sheet.height,
      bottomUp: sheet.bottomUp,
      heightOrder: sheet.bottomUp ? '正高度（自下而上存储）' : '负高度（自上而下存储）',
      bitCount: sheet.bitCount,
      compression: sheet.compression,
      paletteOrder: sheet.blackIsZero ? '黑白（索引0=黑）' : '白黑（索引0=白，已归一化）',
      sliceHeight: sheet.sliceHeight,
      slices: sheet.slices,
      uploadedAt: sheet.uploadedAt,
    };
  }

  /**
   * 请求开始瞬间快照：打开切片底层文件、计算输出几何。
   * @param {{id:string, labels:Array, sheet:object}} order
   * @returns {{width:number, height:number, stride:number, labels:number, slices:Array, close:Function}}
   */
  prepareDownload(order) {
    const labels = order.labels || [];
    if (labels.length === 0) {
      throw new SheetError(409, '底图单尚未出签：出完首张后才能下载，暂不提供下载');
    }
    const sheet = this.get(order.sheetId);
    if (!sheet) {
      throw new SheetError(409, '底图已被清空，无法下载（下载需在清空队列前发起，或重新上传）');
    }
    const h = sheet.sliceHeight;
    for (const l of labels) {
      if (l.sheetId !== sheet.id || l.height !== h || !Number.isInteger(l.sliceIndex)) {
        throw new SheetError(409, '该单的盒签切片信息不完整，无法拼接下载');
      }
      if (l.sliceIndex < 0 || l.sliceIndex >= sheet.slices) {
        throw new SheetError(409, `切片序号 ${l.sliceIndex} 越界，无法拼接下载`);
      }
    }

    let fd;
    try {
      fd = fs.openSync(sheet.filePath, 'r');
    } catch {
      throw new SheetError(409, '底图文件已不可读（可能已被清空），无法下载');
    }

    const slices = [];
    // 自上而下 = 出签顺序；文件按自下而上书写，因此逆序生成切片描述。
    const pixelBase = sheet.offBits;
    for (let i = labels.length - 1; i >= 0; i -= 1) {
      const l = labels[i];
      const k = l.sliceIndex;
      if (sheet.bottomUp) {
        // 正高度：切片 k 在文件中的行（自下而上）为 [absH-(k+1)h, absH-kh)，升序即输出顺序
        slices.push({ fd, base: pixelBase, startRow: sheet.height - (k + 1) * h, rows: h, reverse: false });
      } else {
        // 负高度：切片 k 在文件中的行（自上而下）为 [kh, (k+1)h)，输出需倒序
        slices.push({ fd, base: pixelBase, startRow: k * h, rows: h, reverse: true });
      }
    }
    const outHeight = labels.length * h;
    const geom = { width: sheet.width, outHeight };
    if (outHeight * geom.width > MAX_OUTPUT_PIXELS) {
      try { fs.closeSync(fd); } catch { /* noop */ }
      throw new SheetError(409, `拼接后尺寸 ${geom.width} × ${outHeight} 超过导出上限，无法下载`);
    }

    let closed = false;
    return {
      sheetId: sheet.id,
      originalName: sheet.originalName,
      width: sheet.width,
      height: outHeight,
      stride: sheet.rowStride,
      labels: labels.length,
      slices,
      blackIsZero: sheet.blackIsZero,
      close: () => {
        if (closed) return;
        closed = true;
        try { fs.closeSync(fd); } catch { /* noop */ }
      },
    };
  }

  /**
   * 把快照拼成 1 位未压缩 BMP 写入响应；逐块读写，内存与图像大小无关。
   * @param {import('http').ServerResponse} res
   * @param {ReturnType<SheetStore['prepareDownload']>} layout
   */
  async streamBmp(res, layout) {
    const { width, height, stride, slices, blackIsZero } = layout;
    const imageBytes = stride * height;
    const head = buildBmpHeader(width, height, stride, imageBytes);
    const maybeGc = createGcThrottle();
    try {
      let ok = res.write(head);
      if (ok === false) await waitDrain(res);
      const chunkRows = Math.max(1, Math.floor(CHUNK_BYTES / stride));
      for (const slice of slices) {
        if (res.destroyed) return;
        await this.writeSlice(res, slice, stride, blackIsZero, chunkRows, maybeGc);
      }
    } finally {
      layout.close();
    }
  }

  async writeSlice(res, slice, stride, blackIsZero, chunkRows, maybeGc) {
    const { fd, base, startRow, rows, reverse } = slice;
    if (!reverse) {
      for (let row = startRow; row < startRow + rows; row += chunkRows) {
        const n = Math.min(chunkRows, startRow + rows - row);
        const chunk = await readRows(fd, base, row, n, stride);
        if (!blackIsZero) invertBits(chunk);
        if (res.destroyed) return;
        if (res.write(chunk) === false) await waitDrain(res);
        maybeGc(chunk.length);
      }
      return;
    }
    for (let end = startRow + rows; end > startRow; end -= chunkRows) {
      const start = Math.max(startRow, end - chunkRows);
      const n = end - start;
      const chunk = await readRows(fd, base, start, n, stride);
      if (!blackIsZero) invertBits(chunk);
      for (let i = n - 1; i >= 0; i -= 1) {
        const rowBuf = chunk.subarray(i * stride, (i + 1) * stride);
        if (res.destroyed) return;
        if (res.write(rowBuf) === false) await waitDrain(res);
      }
      maybeGc(chunk.length);
    }
  }
}

async function readRows(fd, base, startRow, rowCount, stride) {
  const buffer = Buffer.allocUnsafe(rowCount * stride);
  const bytes = await readFd(fd, buffer, 0, buffer.length, base + startRow * stride);
  if (bytes !== buffer.length) {
    throw new SheetError(409, '底图文件在下载过程中变得不完整，当次输出中止');
  }
  return buffer;
}

function invertBits(buf) {
  for (let i = 0; i < buf.length; i += 1) buf[i] ^= 0xff;
}

function waitDrain(res) {
  return new Promise((resolve, reject) => {
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
  });
}

/** 生成 1 位未压缩（BI_RGB，黑白调色板）BMP 文件头 + 调色板。 */
function buildBmpHeader(width, height, stride, imageBytes) {
  const offBits = 14 + 40 + 8;
  const fileSize = offBits + imageBytes;
  const buf = Buffer.alloc(offBits);
  buf.write('BM', 0, 'latin1');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt32LE(offBits, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22); // 正数：自下而上
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(1, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(imageBytes, 34);
  buf.writeInt32LE(2835, 38); // 72 DPI
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(2, 46);
  buf.writeUInt32LE(2, 50);
  // 调色板：索引 0 = 黑，索引 1 = 白
  buf.writeUInt32LE(0x00000000, 54);
  buf.writeUInt32LE(0x00ffffff, 58);
  return buf;
}

module.exports = { SheetStore, SheetError, buildBmpHeader, CHUNK_BYTES };
