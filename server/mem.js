'use strict';

// 内存守卫：96 MiB 级上传时，V8 不会因为外部 Buffer 而主动频繁 GC，
// 请求体分块在堆外累积会让 RSS 短时上涨。这里在 Node 内置模块范围内
// 暴露 gc（等效 --expose-gc），并提供一个“按累计字节数触发”的节流器：
// 每写入一定字节请求一次 GC，把 RSS 峰值压到固定水平（与文件大小无关）。

const v8 = require('v8');
const vm = require('vm');

function loadGc() {
  if (typeof global.gc === 'function') return global.gc;
  try {
    v8.setFlagsFromString('--expose-gc');
    const fn = vm.runInNewContext('gc');
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

const gc = loadGc();
const TRIGGER_BYTES = 2 * 1024 * 1024;

/**
 * 创建一个按字节数节流的 GC 触发器。
 * 同时用于大文件上传（multipart 解析）与拼图下载的写入循环：
 * 每累计 triggerBytes 字节触发一次 GC，避免堆外 Buffer 推动 RSS 上涨。
 * @returns {(bytes:number)=>void}
 */
function createGcThrottle(triggerBytes = TRIGGER_BYTES) {
  if (!gc) return () => {};
  let pending = 0;
  return (bytes) => {
    pending += bytes;
    if (pending < triggerBytes) return;
    pending = 0;
    try {
      gc();
    } catch {
      /* GC 失败不影响数据流 */
    }
  };
}

module.exports = { createGcThrottle, gcAvailable: !!gc };
