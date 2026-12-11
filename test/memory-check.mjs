// 零依赖内存核验：启动真实服务进程，测量「空闲 → 单次上传 96 MiB 样图 → 下载已出盒签」的峰值 RSS。
// 运行：node test/memory-check.mjs   （或 npm run check:memory）
//
// 断言：单次上传或单次下载 96 MiB 样图时，服务峰值 RSS 较空闲基线最多增加 32 MiB。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18081;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(ROOT, '.memcheck-data');
const LIMIT_MB = 32;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rssBytes(pid) {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const m = /VmRSS:\s+(\d+) kB/.exec(status);
  return Number(m[1]) * 1024;
}

async function waitHealthy(deadline = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return r.json();
    } catch { /* not up */ }
    await sleep(120);
  }
  throw new Error('server did not become healthy');
}

async function measure(pid, fn, settleMs = 400) {
  const samples = [];
  const timer = setInterval(() => {
    try { samples.push(rssBytes(pid)); } catch { /* exiting */ }
  }, 15);
  try {
    const result = await fn();
    await sleep(settleMs);
    return { result, peak: Math.max(...samples, 0) };
  } finally {
    clearInterval(timer);
  }
}

async function main() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  let failed = 0;
  const report = (ok, name, detail) => {
    console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? `：${detail}` : ''}`);
    if (!ok) failed += 1;
  };

  try {
    await waitHealthy();
    const pid = server.pid;
    // 先触发生成 96 MiB 联排图并等落盘完成，再开始测空闲基线
    const file = path.join(DATA_DIR, 'samples', 'sheet-96mib.bmp');
    for (let i = 0; i < 150; i += 1) {
      if (fs.existsSync(file) && fs.statSync(file).size >= 100663296) break;
      await sleep(100);
    }
    await sleep(2500);

    const idleSamples = [];
    for (let i = 0; i < 30; i += 1) {
      idleSamples.push(rssBytes(pid));
      await sleep(100);
    }
    const idle = Math.max(...idleSamples);
    console.log(`▶ 空闲基线 RSS 峰值 ${(idle / 1048576).toFixed(1)} MiB`);

    if (!fs.existsSync(file)) throw new Error('96 MiB 联排样例未生成');

    // 1) 单次上传 96 MiB 样图（用 curl 从磁盘流式上传，上传客户端不驻留在被测进程里；
    //    若用 Node 的 FormData，测试脚本本身会占用数十 MiB 内存，干扰被测进程的 RSS 观测）
    const boxes = Array.from({ length: 384 }, (_, i) => `H-${String(i + 1).padStart(3, '0')}`).join(',');
    const up = await measure(pid, () => new Promise((resolve, reject) => {
      const child = spawn('curl', [
        '-s', '-o', path.join(DATA_DIR, 'upload-response.json'), '-w', '%{http_code}',
        '-F', `boxes=${boxes}`,
        '-F', 'sliceHeight=512',
        '-F', `file=@${file}`,
        `${BASE}/api/sheets`,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let status = '';
      child.stdout.on('data', (c) => { status += c.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`curl 退出码 ${code}`));
        else resolve({ status: Number(status), json: JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'upload-response.json'), 'utf8')) });
      });
    }));
    if (up.result.status !== 201) throw new Error(`96 MiB 上传失败：${JSON.stringify(up.result.json).slice(0, 300)}`);
    const upDelta = (up.peak - idle) / 1048576;
    report(upDelta <= LIMIT_MB, '上传 96 MiB 样图峰值 RSS 增量', `${upDelta.toFixed(1)} MiB（上限 ${LIMIT_MB} MiB）`);

    // 2) 下载该单已出盒签的拼图（先等出签）
    const orderId = up.result.json.order.id;
    await fetch(`${BASE}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labelMs: 40 }),
    });
    for (let i = 0; i < 600; i += 1) {
      const st = await (await fetch(`${BASE}/api/state`)).json();
      const o = st.state.orders.find((x) => x.id === orderId);
      if (o && o.labels.length >= 40) break;
      await sleep(50);
    }
    const idle2Samples = [];
    for (let i = 0; i < 20; i += 1) {
      idle2Samples.push(rssBytes(pid));
      await sleep(50);
    }
    const idle2 = Math.max(...idle2Samples, idle);
    const dl = await measure(pid, async () => {
      const res = await fetch(`${BASE}/api/orders/${orderId}/sheet.bmp`);
      let total = 0;
      for await (const c of res.body) total += c.length;
      return { status: res.status, total };
    });
    if (dl.result.status !== 200) throw new Error(`拼图下载失败：HTTP ${dl.result.status}`);
    const dlDelta = (dl.peak - idle2) / 1048576;
    report(dlDelta <= LIMIT_MB, '下载 96 MiB 底图拼图峰值 RSS 增量',
      `${dlDelta.toFixed(1)} MiB（${(dl.result.total / 1048576).toFixed(1)} MiB 输出，上限 ${LIMIT_MB} MiB）`);

    // 3) 原始 96 MiB 样图下载（排查页样例入口）
    const idle3 = Math.max(...Array.from({ length: 20 }, () => rssBytes(pid)));
    const sampleDl = await measure(pid, async () => {
      const res = await fetch(`${BASE}/api/samples/large-96mib/file`);
      let total = 0;
      for await (const c of res.body) total += c.length;
      return { status: res.status, total };
    });
    const sampleDelta = (sampleDl.peak - idle3) / 1048576;
    report(sampleDelta <= LIMIT_MB, '下载 96 MiB 本地样例峰值 RSS 增量',
      `${sampleDelta.toFixed(1)} MiB（上限 ${LIMIT_MB} MiB）`);

    console.log(`\n════════ 结果：${failed === 0 ? '通过' : `${failed} 项超限`} ════════`);
    if (failed > 0) process.exitCode = 1;
  } catch (err) {
    console.error('💥 内存核验异常：', err);
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    if (!server.killed) server.kill('SIGKILL');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

main();
