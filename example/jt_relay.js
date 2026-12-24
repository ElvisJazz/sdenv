#!/usr/bin/env node
'use strict';
/**
 * 交行瑞数5 sdenv 单次进程接力器（oneshot 回退，JT_SDENV_RELAY_MODE=oneshot）
 * 每次调用启动一个 Node 进程、重新过挑战（约 1~2s），状态由请求体 PSessionId 显式承载。
 *
 * 用法:
 *   node example/jt_relay.js --api ptCommemorativeCoinsNotice.coin --body '{}'
 * 输出: __JT_READY__ + __JT_RELAY__{id:1,ok,head,body}
 */
const { initSession, callApi, emit } = require('./jt_relay_daemon.js');

function getArg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return dflt;
}

async function main() {
  const api = getArg('--api', 'ptCommemorativeCoinsNotice.coin');
  let body = {};
  const raw = getArg('--body', '{}');
  try { body = JSON.parse(raw); } catch (e) { throw new Error(`--body 非合法 JSON: ${raw}`); }
  const session = await initSession();
  emit('__JT_READY__', { ok: true, ms: session.meta.init_ms });
  const r = await callApi(session, api, body);
  emit('__JT_RELAY__', { id: 1, ok: r.ok, head: r.head, body: r.body, stage: r.stage, error: r.error });
  try { session.dom.window.close(); } catch (e) { /* ignore */ }
  process.exit(r.ok ? 0 : 1);
}

main().catch((e) => {
  emit('__JT_READY__', { ok: false, error: String(e && e.message || e) });
  process.exit(1);
});
