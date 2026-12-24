#!/usr/bin/env node
'use strict';
/**
 * 交行瑞数5 sdenv 长驻单进程 relay 守护程序（权威副本见 tools/网点信息/交通/sdenv_relay/）
 *
 * 架构（docs/sdenv瑞数实验结论.md）:
 *   一次启动(~1.8s): gen1 过挑战(只为拿 cookie) -> 共享 cookieJar 全新加载 gen2(屏蔽心跳 interval)
 *   之后每行 stdin: {"id":n,"api":"ptXxx.coin","body":{...}} -> 页内 XHR(瑞数 hook 自动补后缀)
 *                   -> stdout 一行 __JT_RELAY__{id,ok,head,body}
 *
 * 环境 hack:
 *   1. https.request/get 注入 secureOptions=SSL_OP_LEGACY_SERVER_CONNECT（TLS legacy renegotiation）
 *   2. sdenv-extend setToString writable:false -> true（由 patch_sdenv_extend.py 打补丁）
 *   3. beforeParse 屏蔽 VM 心跳 setInterval 1000/2047/5000/50000，发现未知周期输出 __JT_WARN__
 *
 * 自检: node example/jt_relay_daemon.js --selftest
 *   输出 __JT_META__ + 4 次 __JT_RELAY__（第 4 次延迟 4.5s 越过崩溃窗口）
 */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
process.env.OPENSSL_LEGACY_RENEGOTIATION = '1';

const crypto = require('crypto');
const https = require('https');
const http = require('http');

// ---- 1) TLS legacy renegotiation monkeypatch ----
const SECURE_OPTIONS = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT;
function patchHttpsOptions(options) {
  if (options && typeof options === 'object') {
    options.secureOptions = (options.secureOptions || 0) | SECURE_OPTIONS;
    options.rejectUnauthorized = false;
  }
}
const _httpsRequest = https.request;
https.request = function (...args) {
  const idx = typeof args[0] === 'string' || args[0] instanceof URL ? 1 : 0;
  patchHttpsOptions(args[idx]);
  return _httpsRequest.apply(this, args);
};
const _httpsGet = https.get;
https.get = function (...args) {
  const idx = typeof args[0] === 'string' || args[0] instanceof URL ? 1 : 0;
  patchHttpsOptions(args[idx]);
  return _httpsGet.apply(this, args);
};

// 从 sdenv/example/ 直接引用框架入口，避免 module-alias 在 Windows 下解析 "." 失败
const { jsdomFromUrl, jsdom } = require('../index.js');
const { CookieJar } = jsdom;

const PAGE_URL = process.env.JT_RELAY_PAGE_URL || 'https://apply.95559.com.cn/personbank/commemorativeOrderCoins/index.html';
const ORIGIN = 'https://apply.95559.com.cn';
const UA = process.env.JT_RELAY_UA ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VM_PERIODS = [1000, 2047, 5000, 50000];
const MAX_CALLS = parseInt(process.env.JT_RELAY_MAX_CALLS || '0', 10);
const MAX_SEC = parseInt(process.env.JT_RELAY_MAX_SEC || '0', 10);
const NOTICE_API = 'ptCommemorativeCoinsNotice.coin';
const SELFTEST = process.argv.includes('--selftest');

function emit(prefix, obj) {
  process.stdout.write(prefix + JSON.stringify(obj) + '\n');
}
function warn(obj) {
  emit('__JT_WARN__', obj);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- 2) 心跳 interval 屏蔽 + 未知周期告警 ----
class TimerGuard {
  constructor() {
    this.detected = new Set();
    this.unknownWarned = new Set();
  }
  install(window) {
    const orig = window.setInterval;
    const guard = this;
    window.setInterval = function (fn, ms, ...args) {
      const period = Number(ms) || 0;
      guard.detected.add(period);
      if (VM_PERIODS.includes(period)) {
        return 0; // 屏蔽 VM 心跳，避免签名上下文被刷成 undefined
      }
      if (!guard.unknownWarned.has(period)) {
        guard.unknownWarned.add(period);
        warn({
          type: 'unknown_vm_interval',
          ms: period,
          hint: 'jt_relay_daemon.js 的 VM_PERIODS 需补充该周期',
        });
      }
      return orig.call(window, fn, ms, ...args);
    };
  }
  periods() {
    return Array.from(this.detected).sort((a, b) => a - b);
  }
}

function quietConsole() {
  const noop = () => {};
  return {
    log: noop, warn: noop, error: noop, info: noop, table: noop,
  };
}

async function loadDom(cookieJar, guard) {
  return await jsdomFromUrl(PAGE_URL, {
    cookieJar,
    userAgent: UA,
    beforeParse(window) {
      guard.install(window);
    },
    consoleConfig: quietConsole(),
  });
}

function findRsCookie(cookieJar) {
  let cookies = [];
  try {
    cookies = cookieJar.getCookiesSync(PAGE_URL);
  } catch (e) {
    cookies = [];
  }
  for (const c of cookies) {
    if (c && typeof c.value === 'string' && /^[0-9]/.test(c.value)) {
      return { name: c.key || c.name, first: c.value[0] };
    }
  }
  return { name: '', first: '' };
}

async function waitForChallengeCookie(cookieJar, dom, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rs = findRsCookie(cookieJar);
    if (rs.name && (dom.window.$_ts || rs.first)) {
      return rs;
    }
    await sleep(100);
  }
  return findRsCookie(cookieJar);
}

async function initSession() {
  const t0 = Date.now();
  const cookieJar = new CookieJar();
  const guard1 = new TimerGuard();
  const dom1 = await loadDom(cookieJar, guard1);
  const rs1 = await waitForChallengeCookie(cookieJar, dom1, 8000);
  let exitUrl = '';
  try {
    dom1.window.close();
  } catch (e) { /* ignore */ }

  // gen2: 共享 cookieJar 全新加载，屏蔽心跳 interval
  const guard2 = new TimerGuard();
  const dom2 = await loadDom(cookieJar, guard2);
  await sleep(150);
  const rs = findRsCookie(cookieJar) || rs1;
  return {
    dom: dom2,
    cookieJar,
    guard: guard2,
    meta: {
      rs_cookie_name: rs.name,
      rs_version_char: rs.first,
      vm_periods: VM_PERIODS,
      observed_periods: guard2.periods(),
      init_ms: Date.now() - t0,
      url: PAGE_URL,
      exit_url: exitUrl,
    },
    startedAt: Date.now(),
    calls: 0,
  };
}

// ---- 3) 页内 XHR 调用（瑞数 hook 自动补 ?TBkIFnU0= 后缀）----
async function callApi(session, api, body) {
  const apiName = String(api || '').replace(/\.coin$/, '');
  const tranProcess = 'apply/' + apiName;
  const reqBody = encodeURI('REQ_MESSAGE=' + JSON.stringify({
    REQ_HEAD: { TRAN_PROCESS: tranProcess },
    REQ_BODY: body || {},
  }));
  const url = '/personbank/apply/' + api;
  const window = session.dom.window;

  return await new Promise((resolve) => {
    let xhr;
    try {
      xhr = new window.XMLHttpRequest();
    } catch (e) {
      resolve({ ok: false, stage: 'xhr_create', error: String(e && e.message || e) });
      return;
    }
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { xhr.abort(); } catch (e) { /* ignore */ }
      finish({ ok: false, stage: 'xhr_timeout', error: 'XHR timeout 30s' });
    }, 30000);
    xhr.onreadystatechange = () => {
      if (xhr.readyState !== 4) return;
      clearTimeout(timer);
      if (xhr.status < 200 || xhr.status >= 300) {
        finish({ ok: false, stage: 'http', error: `HTTP ${xhr.status}`, status: xhr.status, text: String(xhr.responseText || '').slice(0, 300) });
        return;
      }
      const text = String(xhr.responseText || '');
      let payload;
      try {
        payload = JSON.parse(text);
      } catch (e) {
        finish({ ok: false, stage: 'json', error: `JSON parse failed: ${text.slice(0, 200)}` });
        return;
      }
      finish({ ok: true, head: payload.RSP_HEAD || {}, body: payload.RSP_BODY || {} });
    };
    try {
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
      xhr.setRequestHeader('Origin', ORIGIN);
      xhr.setRequestHeader('Referer', PAGE_URL);
      xhr.send(reqBody);
    } catch (e) {
      clearTimeout(timer);
      finish({ ok: false, stage: 'xhr_send', error: String(e && e.message || e) });
    }
  });
}

function shouldRotate(session) {
  if (MAX_CALLS > 0 && session.calls >= MAX_CALLS) return true;
  if (MAX_SEC > 0 && (Date.now() - session.startedAt) >= MAX_SEC * 1000) return true;
  return false;
}

async function handleRequest(session, req) {
  const id = req.id;
  const api = req.api || NOTICE_API;
  const body = req.body || {};
  session.calls += 1;
  let result = await callApi(session, api, body);
  // 内建自愈：random 崩溃或 XHR 异常时重建会话并重试一次
  if (!result.ok && /random|xhr_|json|HTTP 4|HTTP 5/i.test(result.error || '')) {
    warn({ type: 'relay_self_heal', api, error: result.error });
    try { session.dom.window.close(); } catch (e) { /* ignore */ }
    session = await initSession();
    emit('__JT_READY__', { ok: true, ms: session.meta.init_ms, rotated: true });
    result = await callApi(session, api, body);
  }
  if (shouldRotate(session)) {
    try { session.dom.window.close(); } catch (e) { /* ignore */ }
    session = await initSession();
    emit('__JT_READY__', { ok: true, ms: session.meta.init_ms, rotated: true });
  }
  return { session, response: { id, ok: result.ok, head: result.head, body: result.body, stage: result.stage, error: result.error } };
}

async function main() {
  const session = await initSession();
  emit('__JT_READY__', { ok: true, ms: session.meta.init_ms });

  if (SELFTEST) {
    emit('__JT_META__', session.meta);
    for (let i = 1; i <= 4; i++) {
      if (i === 4) await sleep(4500); // 越过 ~2s 心跳失效窗口，验证长驻状态
      const { response } = await handleRequest(session, { id: i, api: NOTICE_API, body: {} });
      emit('__JT_RELAY__', response);
    }
    try { session.dom.window.close(); } catch (e) { /* ignore */ }
    process.exit(0);
    return;
  }

  let current = session;
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch (e) {
        warn({ type: 'bad_request', line: line.slice(0, 200) });
        continue;
      }
      try {
        const out = await handleRequest(current, req);
        current = out.session;
        emit('__JT_RELAY__', out.response);
      } catch (e) {
        emit('__JT_RELAY__', { id: req.id, ok: false, stage: 'exception', error: String(e && e.message || e) });
      }
    }
  });
  process.stdin.on('end', () => {
    try { current.dom.window.close(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
}

if (require.main === module) {
  main().catch((e) => {
    emit('__JT_READY__', { ok: false, error: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 800) });
    process.exit(1);
  });
}

module.exports = { initSession, callApi, emit, warn, VM_PERIODS, PAGE_URL, SELFTEST };
