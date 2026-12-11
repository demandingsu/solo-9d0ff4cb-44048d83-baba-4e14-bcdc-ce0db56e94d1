'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Scheduler } = require('./scheduler');
const { parseBoxInput, HttpError, jsonBody } = require('./util');
const { parseBmpHeader, inspectMagic, checkGeometry } = require('./bmp');
const { SheetStore } = require('./sheets');
const { parseMultipart, boundaryFromContentType, MultipartError } = require('./multipart');
const { ensureSamples, ensureLarge96, sampleDir } = require('./samples');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SAMPLE_DIR = sampleDir(DATA_DIR);
const MAX_BODY = 512 * 1024;
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 256 * 1024 * 1024;
const UPLOAD_READ_LIMIT = 1024 * 1024; // 校验阶段只需读取文件头与调色板

const scheduler = new Scheduler();
const sheets = new SheetStore(path.join(DATA_DIR, 'sheets'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

const ENDPOINT_MAP = {
  'GET  /api/health': '服务存活、PID、运行时长、工位与策略概览',
  'GET  /api/state': '完整排查快照：工位、订单（等待/制签时长）、事件流、越序记录',
  'POST /api/orders': '提交单张或整批；body: {kind:"single"|"batch", boxNo?, boxNos?|boxes?|text?}',
  'POST /api/orders/:id/pause': '暂停一笔制签中的单（保留断点、释放工位）',
  'POST /api/orders/:id/resume': '恢复已暂停的单（重新排队、断点续制）',
  'POST /api/orders/:id/cancel': '取消订单',
  'GET  /api/orders/:id/sheet.bmp': '下载该底图单已出盒签的 1 位未压缩 BMP 拼图（按出签顺序自上而下）',
  'GET  /api/sheets': '已入队联排底图清单',
  'POST /api/sheets': 'multipart/form-data 上传联排底图：boxes/boxNos 盒号（支持区间，去重前）、sliceHeight 单签高度、file 图像',
  'POST /api/sheets/validate': '仅校验联排底图并返回报告，不入队（字段同上）',
  'GET  /api/samples': '本地样例清单（完好 / 各类损坏 / 96 MiB 联排图）',
  'GET  /api/samples/:id/file': '下载本地样例图像原始字节',
  'POST /api/config': '在线切换运行配置：{mode:"fifo"|"single", labelMs?:40..5000, fairnessWaitMs?}',
  'POST /api/sample/load': '载入本地样例场景（重置队列并预置一笔正在制签的批单）',
  'POST /api/reset': '清空全部订单与事件（进程不重启）',
};

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 读取一个已落盘文件的前若干字节（用于文件头 / 魔数校验）。 */
function readHead(filePath, bytes = UPLOAD_READ_LIMIT) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const want = Math.min(bytes, size);
    const buf = Buffer.allocUnsafe(want);
    let read = 0;
    while (read < want) {
      const n = fs.readSync(fd, buf, read, want - read, read);
      if (n <= 0) break;
      read += n;
    }
    return { head: buf.subarray(0, read), size };
  } finally {
    fs.closeSync(fd);
  }
}

function sendError(res, err) {
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  jsonBody(res, status, { ok: false, error: err.message || '服务器内部错误', status, code: err.code || undefined });
}

/**
 * 处理联排底图上传（multipart）。validateOnly=true 时只校验不入队。
 * 文件先流式落盘，再读文件头校验；校验失败删除临时文件并报明原因。
 */
async function handleSheetUpload(req, res, url, { validateOnly }) {
  const boundary = boundaryFromContentType(req.headers['content-type']);
  if (!boundary) {
    throw new HttpError(400, '上传联排图需使用 multipart/form-data（字段：file、boxes、sliceHeight）');
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 4 * 1024 * 1024) {
    throw new HttpError(413, `上传超过 ${MAX_UPLOAD_BYTES} 字节上限`);
  }
  const tempPath = sheets.tempPath();
  let parsed;
  try {
    parsed = await parseMultipart(req, boundary, { tempFilePath: tempPath, maxFileBytes: MAX_UPLOAD_BYTES });
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch { /* noop */ }
    if (err instanceof MultipartError && err.status === 413) {
      throw new HttpError(413, `联排图超过 ${MAX_UPLOAD_BYTES} 字节上限`);
    }
    throw err;
  }

  const cleanup = () => { try { fs.unlinkSync(tempPath); } catch { /* noop */ } };
  try {
    if (!parsed.filePath || parsed.fileBytes === 0) {
      throw new HttpError(400, '未收到联排底图文件（字段名 file）');
    }
    const fields = parsed.fields || {};
    const heightRaw = fields.sliceHeight !== undefined ? fields.sliceHeight : url.searchParams.get('sliceHeight');
    if (heightRaw === undefined || heightRaw === null || String(heightRaw).trim() === '') {
      throw new HttpError(400, '缺少单签高度（字段 sliceHeight，正整数像素）');
    }
    const sliceHeight = Number(heightRaw);
    if (!Number.isInteger(sliceHeight) || sliceHeight < 1) {
      throw new HttpError(400, `单签高度无效：${heightRaw}（需为正整数像素值）`);
    }
    const boxField = fields.boxes !== undefined ? fields.boxes
      : fields.boxNos !== undefined ? fields.boxNos
        : url.searchParams.get('boxes');
    if (boxField === undefined || boxField === null || !String(boxField).trim()) {
      throw new HttpError(400, '请填写盒号（字段 boxes，支持逗号/空格/换行分隔与区间）');
    }
    const boxesRaw = parseBoxInput(String(boxField), { dedupe: false });

    let info;
    try {
      info = readHead(tempPath);
    } catch (err) {
      throw new HttpError(500, `读取上传文件失败：${err.message}`);
    }
    // 先做魔数判定（便于报明“魔数错误”），再做完整头部校验
    const magic = inspectMagic(info.head);
    if (!magic.ok) {
      const e = new HttpError(400, magic.message);
      e.code = 'MAGIC';
      throw e;
    }
    const geometry = parseBmpHeader(info.head, { fileSize: info.size });
    const geom = checkGeometry(geometry, sliceHeight);
    if (geometry.absHeight % sliceHeight !== 0) {
      const e = new HttpError(400,
        `总高不符：底图总高 ${geometry.absHeight}px 不是单签高度 ${sliceHeight}px 的整数倍（余 ${geometry.absHeight % sliceHeight}px）`);
      e.code = 'GEOMETRY';
      throw e;
    }
    if (geom.slices !== boxesRaw.length) {
      const e = new HttpError(400,
        `总高不符：按单签高度 ${sliceHeight}px 展开得到 ${geom.slices} 张切片，与去重前的 ${boxesRaw.length} 个盒号不符`);
      e.code = 'GEOMETRY';
      throw e;
    }
    const boxesKept = new Set(boxesRaw).size;
    const duplicates = boxesRaw.length - boxesKept;

    const report = {
      ok: true,
      validated: true,
      geometry: {
        width: geometry.width,
        height: geometry.height,
        absHeight: geometry.absHeight,
        bottomUp: geometry.bottomUp,
        heightOrder: geometry.bottomUp ? '正高度（自下而上存储）' : '负高度（自上而下存储）',
        rowStride: geometry.rowStride,
        imageBytes: geometry.imageBytes,
        bitCount: geometry.bitCount,
        compression: geometry.compression,
        paletteOrder: geometry.blackIsZero ? '黑白（索引0=黑）' : '白黑（索引0=白）',
      },
      sliceHeight,
      slices: geom.slices,
      boxesRaw: boxesRaw.length,
      boxesKept,
      duplicates,
      fileBytes: info.size,
      filename: parsed.fields && parsed.fields.filename,
    };

    if (validateOnly) {
      cleanup();
      return jsonBody(res, 200, { ok: true, report });
    }

    const sheet = sheets.registerUpload({
      tempPath,
      filename: parsed.fields && parsed.fields.filename ? parsed.fields.filename : `sheet-${Date.now()}.bmp`,
      fileSize: info.size,
      sliceHeight,
      rawBoxCount: boxesRaw.length,
      header: info.head,
    });
    const order = scheduler.createSheetOrder(boxesRaw, sheet, {
      filename: sheet.originalName,
      source: 'sheet-upload',
    });
    return jsonBody(res, 201, {
      ok: true,
      report,
      sheet: sheets.serialize(sheet),
      order: scheduler.serializeOrder(order),
      state: url.searchParams.get('state') === '1' ? scheduler.getState() : undefined,
    });
  } finally {
    // 已入队时 registerUpload 会 rename 临时文件，这里删除是幂等的
    cleanup();
  }
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  // 防路径穿越
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    return jsonBody(res, 403, { ok: false, error: '禁止访问' });
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      //  SPA 式回退到 index（本应用只有单页）
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(fallback, (e2, data) => {
        if (e2) return jsonBody(res, 404, { ok: false, error: '资源不存在' });
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(data);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=30',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/**
 * 以较小的读取块把文件送进响应，避免 96 MiB 读取流一次性放大堆内存。
 * 对端断开时停止读取。
 */
function streamFile(res, filePath) {
  return new Promise((resolve) => {
    let offset = 0;
    let closed = false;
    const size = fs.statSync(filePath).size;
    const fd = fs.openSync(filePath, 'r');
    // 缓冲区复用：整份文件只分配一次，不随文件大小增长（RSS 稳定）。
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const finish = () => {
      if (closed) return;
      closed = true;
      try { fs.closeSync(fd); } catch { /* noop */ }
      resolve();
    };
    const pump = () => {
      if (closed) return;
      if (res.destroyed) return finish();
      if (offset >= size) {
        res.end();
        return finish();
      }
      const want = Math.min(chunk.length, size - offset);
      fs.read(fd, chunk, 0, want, offset, (err, bytesRead) => {
        if (err || bytesRead <= 0) return finish();
        offset += bytesRead;
        const ok = res.write(chunk.subarray(0, bytesRead));
        if (ok) pump();
        else res.once('drain', pump);
      });
    };
    res.once('close', finish);
    pump();
  });
}

let sampleCache = null;
let samplePromise = null;
async function listSamples() {
  if (sampleCache) return sampleCache;
  if (!samplePromise) {
    samplePromise = ensureSamples(SAMPLE_DIR, { includeLarge: false })
      .then((list) => { sampleCache = list; return list; })
      .finally(() => { samplePromise = null; });
  }
  return samplePromise;
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (method === 'GET' && p === '/api/health') {
    const s = scheduler.getState();
    return jsonBody(res, 200, {
      ok: true,
      service: 'box-label-queue-diagnostic',
      pid: s.service.pid,
      bootedAt: s.service.bootedAt,
      uptimeMs: s.service.uptimeMs,
      stationCount: s.service.stationCount,
      activeStations: s.summary.activeStations,
      mode: s.config.mode,
      labelMs: s.config.labelMs,
      orders: s.summary.totalOrders,
    });
  }

  if (method === 'GET' && p === '/api/state') {
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'GET' && p === '/api') {
    return jsonBody(res, 200, { ok: true, endpoints: ENDPOINT_MAP });
  }

  if (method === 'GET' && p === '/api/sheets') {
    return jsonBody(res, 200, {
      ok: true,
      sheets: [...sheets.sheets.values()].map((s) => sheets.serialize(s)),
    });
  }

  if (method === 'POST' && p === '/api/sheets') {
    return handleSheetUpload(req, res, url, { validateOnly: false });
  }

  if (method === 'POST' && p === '/api/sheets/validate') {
    return handleSheetUpload(req, res, url, { validateOnly: true });
  }

  if (method === 'GET' && p === '/api/samples') {
    const list = await listSamples();
    return jsonBody(res, 200, {
      ok: true,
      samples: Object.values(list).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        expect: s.expect,
        sliceHeight: s.sliceHeight,
        boxes: s.boxes,
        large: !!s.large,
        fileUrl: `/api/samples/${encodeURIComponent(s.id)}/file`,
      })),
    });
  }

  const sampleFile = /^\/api\/samples\/([A-Za-z0-9_-]+)\/file$/.exec(p);
  if (method === 'GET' && sampleFile) {
    const list = await listSamples();
    const wanted = sampleFile[1];
    let sample = list[wanted] || Object.values(list).find((s) => s.id === wanted);
    if (!sample) return jsonBody(res, 404, { ok: false, error: `样例不存在：${sampleFile[1]}` });
    if (sample.large) {
      const big = await ensureLarge96(SAMPLE_DIR);
      sample = { ...sample, path: big.path, bytes: big.bytes };
    }
    const stat = fs.statSync(sample.path);
    res.writeHead(200, {
      'Content-Type': 'image/bmp',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${sample.filename}"`,
    });
    return streamFile(res, sample.path);
  }

  const sheetDownload = /^\/api\/orders\/([A-Za-z0-9_-]+)\/sheet\.bmp$/.exec(p);
  if ((method === 'GET' || method === 'HEAD') && sheetDownload) {
    const id = sheetDownload[1];
    const order = scheduler.orders.get(id);
    if (!order) return jsonBody(res, 404, { ok: false, error: `订单不存在：${id}`, status: 404 });
    if (!order.sheetId) {
      return jsonBody(res, 409, { ok: false, error: `订单 ${id} 不是底图单，没有可下载的联排底图`, status: 409 });
    }
    if (order.labels.length === 0) {
      return jsonBody(res, 409, { ok: false, error: '底图单尚未出签：出完首张后才能下载，暂不提供下载', status: 409 });
    }
    if (method === 'HEAD') {
      return res.end();
    }
    // 快照在请求开始瞬间固定：之后继续出签 / 取消 / 清空队列都不影响当次输出
    const layout = sheets.prepareDownload(order);
    res.writeHead(200, {
      'Content-Type': 'image/bmp',
      'Content-Disposition': `attachment; filename="${downloadName(order)}"`,
      'Cache-Control': 'no-store',
      'Content-Length': 14 + 40 + 8 + layout.stride * layout.height,
      'X-Sheet-Id': layout.sheetId,
      'X-Sheet-Labels': String(layout.labels),
      'X-Sheet-Width': String(layout.width),
      'X-Sheet-Height': String(layout.height),
    });
    await sheets.streamBmp(res, layout);
    return res.end();
  }

  if (method === 'POST' && p === '/api/orders') {
    const body = await readBody(req);
    // 兼容多种盒号载荷：boxNo（单张）、boxNos（数组）、boxes/text/boxInput（数组或分隔文本/区间）
    const rawInput = body.boxInput !== undefined
      ? body.boxInput
      : [body.boxNo, body.boxNos, body.boxes, body.text].filter((v) => v !== undefined);
    const boxes = parseBoxInput(
      rawInput.length === 1 && typeof rawInput[0] === 'string' ? rawInput[0] : rawInput,
    );
    let kind = body.kind;
    if (kind !== 'single' && kind !== 'batch') {
      kind = boxes.length === 1 ? 'single' : 'batch';
    }
    const order = scheduler.createOrder(boxes, kind, { source: 'manual' });
    return jsonBody(res, 201, { ok: true, order: scheduler.serializeOrder(order) });
  }

  const actionMatch = /^\/api\/orders\/([A-Za-z0-9_-]+)\/(pause|resume|cancel)$/.exec(p);
  if (method === 'POST' && actionMatch) {
    const [, id, action] = actionMatch;
    if (action === 'pause') scheduler.pauseOrder(id);
    else if (action === 'resume') scheduler.resumeOrder(id);
    else scheduler.cancelOrder(id);
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    const config = scheduler.updateConfig(body);
    return jsonBody(res, 200, { ok: true, config, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/sample/load') {
    const scenario = scheduler.loadSample();
    sheets.clear();
    return jsonBody(res, 200, { ok: true, scenario, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/reset') {
    const config = scheduler.reset();
    sheets.clear();
    return jsonBody(res, 200, { ok: true, config, state: scheduler.getState() });
  }

  return jsonBody(res, 404, { ok: false, error: `接口不存在：${method} ${p}` });
}

function downloadName(order) {
  const base = order.sheetMeta && order.sheetMeta.filename
    ? String(order.sheetMeta.filename).replace(/\.bmp$/i, '')
    : order.id;
  const safe = base.replace(/[^A-Za-z0-9._一-龥-]/g, '_').slice(0, 80) || order.id;
  return `${safe}-labels-${order.labels.length}.bmp`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end();
      }
      serveStatic(req, res, url.pathname);
    } else {
      jsonBody(res, 405, { ok: false, error: 'Method Not Allowed' });
    }
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else res.end();
  }
});

const ENABLE_SAMPLES = process.env.SAMPLES !== 'off';
const WARM_LARGE_SAMPLE = process.env.WARM_LARGE_SAMPLE !== 'off';
if (ENABLE_SAMPLES) {
  listSamples().then(async (list) => {
    console.log(` 本地样例已生成于 ${SAMPLE_DIR}（${Object.keys(list).length} 项）`);
    if (WARM_LARGE_SAMPLE) {
      // 启动时把 96 MiB 联排大图落盘一次：之后的“上传 / 下载 96 MiB 样图”
      // 不会夹杂样例生成的内存尖峰，服务常驻 RSS 保持平稳。
      const big = await ensureLarge96(SAMPLE_DIR);
      console.log(` 96 MiB 联排大图已就绪：${big.width}×${big.height}，${big.slices} 张切片，${(big.bytes / 1048576).toFixed(1)} MiB`);
    }
  }).catch((err) => console.error('[samples] 生成样例失败：', err.message));
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('==============================================================');
  console.log(' 标本库盒签集中补打 · 排队排查台');
  console.log(` 服务进程 PID=${process.pid}  监听 http://0.0.0.0:${PORT}`);
  console.log(` 本机访问 http://localhost:${PORT}  （API 概览 /api）`);
  console.log(' 固定工位：2 ｜ 策略：fifo（可在线切换 single，进程不重启）');
  console.log('==============================================================');
});

const shutdown = (sig) => {
  console.log(`\n[server] 收到 ${sig}，关闭中…`);
  scheduler.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => console.error('[uncaught]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

module.exports = { server, scheduler };
