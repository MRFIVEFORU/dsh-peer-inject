/**
 * dsh-peer-inject —— 让「另一个信道／另一个 agent 说的话」以**可反查的来源**进会话。
 *
 * ★ 为什么要它：
 *   现在从外部信道投进来的话，走 `session/prompt`，落进会话是 `role:"user"` · `source.kind:"user"`
 *   —— 和用户键击**同形**，除自贴的标头外无法分辨。那叫「借用户的嘴说话」，不叫它自己开口。
 *   本插件把这类投递改成 `source.kind:"peer-message"`：会话日志里能反查到是哪条信道、哪个会话投的；
 *   前端那句 `if (source.kind !== "user")` 会把它分到 context 行，**不再画成用户气泡**。
 *
 * ★ 它**不改** role（仍是 user）⇒ 会话格式 v4 不动、适配器不动、core 零改动。
 *   代价（写清楚，别当它不存在）：出网时 wireRole 仍与真人同为 user —— 模型侧分不出。
 *
 * ★ 判据（三条）：
 *   ① role≠user —— **本档不满足**，只满足「来源可反查」（source.kind 独立、带信道与会话 id）；
 *   ② 不渲染成用户气泡 —— 满足（显示为 context 行，标题＝kind 字符串）；
 *   ③ 仍进下一轮上下文 —— 满足（steer：空闲驱动起一轮，运行中在下一 step 边界被消费）。
 *
 * ★ 边界（量到的，不是猜的）：只能在宿主**持有**该会话时投递。
 *   agent 只在 `agent/created` 时登记、`agent/disposed` 时摘掉；没登记就回 404 NO_AGENT。
 *
 * ★ 安全：只听 127.0.0.1、查 remoteAddress 回环、要口令文件（3000 系列端口各管各的）。
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const name = 'peer-inject';

/**
 * ★ 2026-10-21 19:2x 改：**不 import `@deepseek-ai/dsh-llm`**。
 *   量到的：profile 的 node_modules 里根本没有 `@deepseek-ai/*`（只有 6 个本地插件，`.pnpm` 是空的），
 *   插件若从 profile 一侧 import 它，运行时可能解析不到 ⇒ 宿主启动时这个插件会静默失效。
 *   而 `createUserMessage` 的实现只是 `{...input, role:'user', id: uuid}` ＋ 深冻结（dsh-llm/lib/types/message.js），
 *   照它逐字复刻即可，零依赖。★ 若哪天宿主改了形状，这里要跟着改 —— 所以把出处写在这里。
 */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function createUserMessage(input) {
  return deepFreeze(
    structuredClone({ ...input, role: 'user', id: randomUUID() }),
  );
}

const DEFAULT_PORT = 9310;
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
const DEFAULT_TOKEN_FILE = joinPath(tmpdir(), 'dsh-peer-inject-token.txt');
const MAX_BODY = 64 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * @param {object} ctx cordis 上下文
 * @param {object} [config] 来自 cordis.patch.yml 的 config
 * @param {number} [config.port]
 * @param {string} [config.tokenFile]
 * @param {string} [config.kind] 默认 'peer-message'
 * @param {Function} [config.createUserMessage] 测试注入口（缺省从 @deepseek-ai/dsh-llm 动态取）
 */
export function apply(ctx, config = {}) {
  const port = Number(config.port ?? process.env.PEER_INJECT_PORT ?? DEFAULT_PORT);
  const tokenFile = String(config.tokenFile ?? process.env.PEER_INJECT_TOKEN_FILE ?? DEFAULT_TOKEN_FILE);
  const kind = String(config.kind ?? 'peer-message');

  /** sessionId → live Agent（只在宿主持有会话期间有效） */
  const live = new Map();
  let seen = 0;

  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      live.set(agent.session.id, agent);
      seen += 1;
    });
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      live.delete(agent.session.id);
    });
    return () => {
      offCreated();
      offDisposed();
      live.clear();
    };
  });

  /** 造消息的函数：缺省用本文件里那份零依赖复刻；自测可注入假的 */
  const make = config.createUserMessage ?? createUserMessage;

  const token = () => {
    if (!existsSync(tokenFile)) return null;
    const t = readFileSync(tokenFile, 'utf8').trim();
    return t || null;
  };

  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(body);
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  async function onPeer(req, res) {
    if (!LOOPBACK.has(req.socket.remoteAddress)) {
      return sendJson(res, 403, { ok: false, code: 'NOT_LOOPBACK', msg: '只收回环' });
    }
    const want = token();
    if (!want) return sendJson(res, 503, { ok: false, code: 'NO_TOKEN_FILE', msg: '缺口令文件 ' + tokenFile });
    const given = String(req.headers['x-peer-token'] || '').replace(/^Bearer\s+/i, '').trim();
    if (given !== want) return sendJson(res, 401, { ok: false, code: 'BAD_TOKEN', msg: '口令不对' });

    let raw;
    try { raw = await readBody(req); } catch (e) { return sendJson(res, e.status || 400, { ok: false, code: 'BAD_BODY', msg: String(e.message) }); }
    let j;
    try { j = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { ok: false, code: 'BAD_JSON', msg: 'body 不是 JSON' }); }

    const sessionId = String(j.sessionId || '').trim();
    const text = String(j.text || '').trim();
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'NO_SESSION', msg: '缺 sessionId' });
    if (!text) return sendJson(res, 400, { ok: false, code: 'EMPTY_TEXT', msg: 'text 是空的' });

    const agent = live.get(sessionId);
    if (!agent) {
      return sendJson(res, 404, {
        ok: false, code: 'NO_AGENT',
        msg: '宿主没持有这条会话（只有 agent/created 过的会话能投）',
        held: live.size,
      });
    }

    const steer = j.wake === 'inject' ? 'inject' : j.wake === 'followup' ? 'followup' : 'steer';
    const source = {
      kind,
      form: 'relay',
      channel: String(j.channel || 'unknown'),
      ...(j.senderSessionId ? { senderSessionId: String(j.senderSessionId) } : {}),
    };
    let message;
    try {
      message = make({ content: [{ type: 'text', text }], source });
    } catch (e) {
      return sendJson(res, 500, { ok: false, code: 'CREATE_FAILED', msg: String(e?.message ?? e) });
    }
    try {
      agent[steer](message);
    } catch (e) {
      return sendJson(res, 500, { ok: false, code: 'DELIVER_FAILED', msg: String(e?.message ?? e) });
    }
    return sendJson(res, 200, {
      ok: true, sessionId, kind, form: source.form, channel: source.channel,
      chars: text.length, delivered: steer,
    });
  }

  const server = createServer((req, res) => {
    const url = String(req.url || '').split('?')[0];
    if (url === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, held: live.size, seen, port, kind, hasToken: !!token() });
    }
    if (url === '/peer') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'METHOD', msg: '用 POST' });
      return onPeer(req, res).catch((e) => {
        try { sendJson(res, 500, { ok: false, code: 'INTERNAL', msg: String(e?.message ?? e) }); } catch {}
      });
    }
    return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', msg: '只有 POST /peer 与 GET /health' });
  });

  server.on('error', (e) => {
    // 端口被占等：只嚷一声，不拖垮宿主
    try { ctx.logger?.error?.(`[peer-inject] 监听 ${port} 失败: ${e?.message}`); } catch {}
  });
  server.listen(port, '127.0.0.1');

  ctx.effect(() => () => new Promise((r) => server.close(() => r())));

  return { port, server };
}
