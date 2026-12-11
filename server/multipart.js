'use strict';

// 极简流式 multipart/form-data 解析器（零依赖）。
//
// 用途：排查页上传联排底图（可能 96 MiB）时，文件部分直接以同步写落盘，
// 不在内存中拼接整个请求体；文本字段限制 1 MiB，文件部分限制由调用方通过
// maxFileBytes 控制。解析失败（边界缺失、数据流中断）时抛出错误，调用方删除临时文件。
//
// 内存：文件部分的数据块一边接收一边写入临时文件，最多只保留一个边界长度级别的
// 尾巴；并按累计字节数节流触发 GC，96 MiB 上传时服务 RSS 只增加少量固定缓冲，
// 不随文件大小增长。

const fs = require('fs');
const { createGcThrottle } = require('./mem');

const HEADER_END = Buffer.from('\r\n\r\n');
const MAX_HEADER_BYTES = 32 * 1024;
const MAX_FIELD_BYTES = 1024 * 1024;
const FILE_FIELD_NAMES = new Set(['file', 'image', 'sheet', 'bmp', 'upload']);
const EMPTY = Buffer.alloc(0);

class MultipartError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.code = 'MULTIPART';
  }
}

function boundaryFromContentType(contentType) {
  if (!contentType) return null;
  const m = /^multipart\/form-data\b/i.exec(contentType);
  if (!m) return null;
  const b = /boundary\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!b) throw new MultipartError(400, 'multipart/form-data 缺少 boundary 参数');
  const boundary = (b[1] || b[2] || '').trim();
  if (!boundary || boundary.length > 200) throw new MultipartError(400, 'multipart boundary 无效');
  return boundary;
}

function parsePartHeaders(raw) {
  const headers = {};
  for (const line of raw.split('\r\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  const disposition = headers['content-disposition'] || '';
  const nameMatch = /;\s*name\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  const fileMatch = /;\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  return {
    name: nameMatch ? (nameMatch[1] !== undefined ? nameMatch[1] : nameMatch[2]) : '',
    filename: fileMatch ? (fileMatch[1] !== undefined ? fileMatch[1] : fileMatch[2]) : null,
    contentType: headers['content-type'] || '',
  };
}

/**
 * 流式解析 multipart 请求。
 * @param {import('http').IncomingMessage} req
 * @param {string} boundary
 * @param {{tempFilePath:string, maxFileBytes?:number}} opts
 * @returns {Promise<{fields:Object<string,string>, filePath:string|null, fileBytes:number}>}
 */
function parseMultipart(req, boundary, opts) {
  const delim = Buffer.from(`\r\n--${boundary}`);
  const maxFileBytes = opts.maxFileBytes || Infinity;
  const keepBytes = delim.length + 4;

  return new Promise((resolve, reject) => {
    let carry = Buffer.from('\r\n'); // 首个边界也按 “\r\n--boundary” 形态匹配
    let state = 'preamble';
    let part = null;
    let sink = null;
    let filePath = null;
    let fileBytes = 0;
    let fd = null;
    let settled = false;
    const fields = {};
    // 大文件上传时按累计字节数触发 GC，避免堆外 Buffer 累积推高 RSS
    const maybeGc = createGcThrottle();

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', fail);
      req.removeListener('aborted', onAborted);
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* noop */ }
        fd = null;
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const openSink = () => {
      if (part.filename !== null || FILE_FIELD_NAMES.has(part.name)) {
        if (!filePath) {
          filePath = opts.tempFilePath;
          fd = fs.openSync(filePath, 'w');
          sink = { kind: 'file' };
        } else {
          sink = { kind: 'discard' }; // 只取第一个文件部分
        }
      } else {
        sink = { kind: 'field', chunks: [], bytes: 0 };
      }
    };

    const writeData = (data) => {
      if (!data || data.length === 0) return;
      if (!sink) return;
      if (sink.kind === 'file') {
        fileBytes += data.length;
        if (fileBytes > maxFileBytes) throw new MultipartError(413, `上传文件过大（超过 ${maxFileBytes} 字节）`);
        let written = 0;
        while (written < data.length) {
          written += fs.writeSync(fd, data, written, data.length - written);
        }
        maybeGc(data.length);
      } else if (sink.kind === 'field') {
        sink.bytes += data.length;
        if (sink.bytes > MAX_FIELD_BYTES) throw new MultipartError(413, '表单字段过大');
        sink.chunks.push(Buffer.from(data));
      }
    };

    const endSink = () => {
      if (!sink) return;
      if (sink.kind === 'file') {
        fs.closeSync(fd);
        fd = null;
      } else if (sink.kind === 'field') {
        fields[part.name] = Buffer.concat(sink.chunks).toString('utf8');
      }
      sink = null;
    };

    /**
     * 推进非文件体状态：preamble / after-boundary / headers。
     * 到达 body 状态时返回剩余数据（交给 consumeBody）；需要更多数据时把尾巴存入 carry 并返回 null。
     */
    const advanceToBody = (buf, final) => {
      for (;;) {
        if (state === 'preamble') {
          const idx = buf.indexOf(delim);
          if (idx < 0) {
            if (final) throw new MultipartError(400, 'multipart 数据流截断：未找到首个分隔边界');
            carry = Buffer.from(buf.subarray(Math.max(0, buf.length - keepBytes)));
            return null;
          }
          buf = buf.subarray(idx + delim.length);
          state = 'after-boundary';
        } else if (state === 'after-boundary') {
          if (buf.length < 2) {
            if (final) throw new MultipartError(400, 'multipart 数据流截断：边界不完整');
            carry = Buffer.from(buf);
            return null;
          }
          if (buf[0] === 0x2d && buf[1] === 0x2d) {
            state = 'done';
            carry = EMPTY;
            return null;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) {
            buf = buf.subarray(2);
            state = 'headers';
          } else {
            throw new MultipartError(400, 'multipart 边界格式错误');
          }
        } else if (state === 'headers') {
          const idx = buf.indexOf(HEADER_END);
          if (idx < 0) {
            if (final) throw new MultipartError(400, 'multipart 数据流截断：分段头不完整');
            if (buf.length > MAX_HEADER_BYTES) throw new MultipartError(400, 'multipart 分段头过大');
            carry = Buffer.from(buf);
            return null;
          }
          part = parsePartHeaders(buf.subarray(0, idx).toString('utf8'));
          buf = buf.subarray(idx + HEADER_END.length);
          state = 'body';
          openSink();
          return buf;
        } else {
          return null;
        }
      }
    };

    /**
     * 文件体状态：carry 最多保留一个边界长度级别的尾巴，内存与文件大小无关。
     * 找到结束边界时写入剩余数据、收尾当前分段，并返回边界之后的剩余字节。
     */
    const consumeBody = (chunk) => {
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      carry = EMPTY;
      const idx = data.indexOf(delim);
      if (idx >= 0) {
        writeData(data.subarray(0, idx));
        endSink();
        part = null;
        state = 'after-boundary';
        const rest = data.subarray(idx + delim.length);
        return rest.length ? rest : null;
      }
      if (data.length > keepBytes) {
        writeData(data.subarray(0, data.length - keepBytes));
        carry = Buffer.from(data.subarray(data.length - keepBytes));
      } else if (data.length > 0) {
        carry = Buffer.from(data);
      }
      return null;
    };

    const push = (chunk) => {
      let cur = chunk;
      for (;;) {
        if (state === 'body') {
          const next = consumeBody(cur);
          if (next === null) return;
          cur = next;
        } else if (state === 'done') {
          return;
        } else {
          const buf = carry.length ? Buffer.concat([carry, cur]) : cur;
          carry = EMPTY;
          const next = advanceToBody(buf, false);
          if (next === null) return;
          cur = next;
        }
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      try {
        push(chunk);
      } catch (err) {
        fail(err);
      }
    };

    const onEnd = () => {
      if (settled) return;
      try {
        if (state === 'body') {
          throw new MultipartError(400, 'multipart 数据流截断：缺少结束边界');
        }
        if (state !== 'done') {
          const buf = carry;
          carry = EMPTY;
          advanceToBody(buf, true);
        }
        if (state !== 'done') throw new MultipartError(400, 'multipart 数据流不完整');
        settled = true;
        cleanup();
        resolve({ fields, filePath, fileBytes });
      } catch (err) {
        fail(err);
      }
    };

    const onAborted = () => fail(new MultipartError(400, 'multipart 上传被中断'));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', fail);
    req.on('aborted', onAborted);
  });
}

module.exports = { parseMultipart, boundaryFromContentType, MultipartError };
