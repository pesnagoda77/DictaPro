/**
 * billing-api: сервис кодов активации (промо) + сверка покупок Google Play + сессии для ИИ.
 * v2 (14.10.2026, задача 102): + POST /session — короткоживущий токен для вызовов ИИ
 *   (по валидной подписке/пакетам; HMAC SESSION_KEY), + /admin/credit, /admin/state.
 * Секреты: ADMIN_KEY, PLAY_SA_JSON, SESSION_KEY. KV bindings: CODES, STATE.
 */
const TIER_HOURS = { diary: 10, assistant: 20, unlimited: 40 };
const PACK_HOURS = { pack_1h: 1, pack_10h: 10, pack_50h: 50, pack_200h: 200 };
const TOKEN_TTL_SEC = 12 * 3600;

// ---- Талоны (мандаты) для офлайн-работы ----
const MANDATE_TTL_MS = 6 * 3600 * 1000;        // сколько живёт талон
const FREE_DAILY_MS = 30 * 60 * 1000;          // бесплатные 30 минут в день
// Потолки офлайна по тарифам: сколько можно потратить по одному талону
// и сколько разрешено добрать в долг до появления сети.
const PLAN_OFFLINE = {
  diary:     { capMs: 2 * 3600 * 1000, debtMs: 4 * 3600 * 1000 },
  assistant: { capMs: 4 * 3600 * 1000, debtMs: 10 * 3600 * 1000 },
  unlimited: { capMs: 8 * 3600 * 1000, debtMs: 16 * 3600 * 1000 },
};
const MANDATE_KID = '2026a';
const PLAN_TR_HOURS = { diary: 24, assistant: 120, unlimited: null }; // часы расшифровки по тарифу
const DAY_LOCK_MS = 20 * 3600 * 1000;          // новый день не раньше, чем через 20 часов

// Старые сборки понимают только active / canceled_active / expired / refunded.
// Здесь — как точный статус выглядит для них: грейс считается оплаченным,
// удержание и пауза — как истечение, отзыв — как возврат.
const COMPAT_STATUS = {
  active: 'active',
  canceled_active: 'canceled_active',
  grace_active: 'canceled_active',
  on_hold: 'expired',
  paused: 'expired',
  expired: 'expired',
  revoked: 'refunded',
  unknown: 'unknown',
};

function b_days(url) {
  const v = url.searchParams.get('days');
  return v ? Number(v) : 0;
}

export default {
  async scheduled(event, env, ctx) {
    try { await sweepVoided(env, 3); } catch (e) {}
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
    try {
      if (url.pathname === '/health') return json({ ok: true, service: 'billing-api', v: 3, ts: Date.now() });
      if (url.pathname === '/redeem' && request.method === 'POST') return await redeem(request, env);
      if (url.pathname === '/verify' && request.method === 'POST') return await verify(request, env);
      if (url.pathname === '/session' && request.method === 'POST') return await session(request, env);
      if (url.pathname === '/usage' && request.method === 'POST') return await usageReport(request, env);
      if (url.pathname.startsWith('/admin/')) return await admin(request, env, url);
      return json({ ok: false, error: 'not_found' }, 404);
    } catch (e) {
      return json({ ok: false, error: 'server', detail: String(e).slice(0, 200) }, 500);
    }
  },
};

function cors() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-admin-key',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  };
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors() },
  });
}

async function redeem(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !body.code || !body.appId || !body.deviceId) return json({ ok: false, error: 'not_found' }, 400);
  const code = String(body.code).trim().toUpperCase();
  const key = 'code:' + code;
  const raw = await env.CODES.get(key);
  if (!raw) return json({ ok: false, error: 'not_found' });
  const rec = JSON.parse(raw);
  if (rec.enabled === false) return json({ ok: false, error: 'disabled' });
  if (rec.appId && rec.appId !== body.appId) return json({ ok: false, error: 'not_found' });
  const now = Date.now();
  if (rec.expiresAt && now > rec.expiresAt) return json({ ok: false, error: 'expired' });
  rec.used = rec.used || {};
  const used = rec.used[body.deviceId];
  const limit = (rec.limit === 0 || rec.limit === null || rec.limit === undefined) ? null : rec.limit;
  if (used) {
    return json({
      ok: true, alreadyUsed: true, tier: rec.tier, expiresAt: used.exp,
      remaining: limit === null ? null : Math.max(0, limit - Object.keys(rec.used).length),
    });
  }
  const count = Object.keys(rec.used).length;
  if (limit !== null && count >= limit) return json({ ok: false, error: 'limit' });
  const userExp = (rec.durationDays === null || rec.durationDays === undefined) ? null : now + rec.durationDays * 86400000;
  rec.used[body.deviceId] = { at: now, exp: userExp };
  await env.CODES.put(key, JSON.stringify(rec));
  return json({
    ok: true, tier: rec.tier, expiresAt: userExp,
    remaining: limit === null ? null : Math.max(0, limit - Object.keys(rec.used).length),
  });
}

// ---------- Талоны: подпись Ed25519, границы дня по часовому поясу ----------
function b64uDecode(s) {
  const b = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = b + '='.repeat((4 - (b.length % 4)) % 4);
  const raw = atob(pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function signMandate(env, payload) {
  const keyB64 = env.FREE_SIGN_KEY;
  if (!keyB64) return null;
  try {
    const der = b64uDecode(keyB64);
    const key = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
    const body = b64urlStr(JSON.stringify(payload));
    const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode('m1.' + body));
    return 'm1.' + body + '.' + b64urlBytes(new Uint8Array(sig));
  } catch (e) {
    return null;
  }
}

function localDayKey(ms, tzOffsetMin) {
  return new Date(ms + (Number(tzOffsetMin) || 0) * 60000).toISOString().slice(0, 10);
}

function dayBoundsMs(dayKey, tzOffsetMin) {
  const startMs = Date.parse(dayKey + 'T00:00:00Z') - (Number(tzOffsetMin) || 0) * 60000;
  return { startMs, endMs: startMs + 24 * 3600 * 1000 };
}

function monthBoundsMs(monthKey, tzOffsetMin) {
  const startMs = Date.parse(monthKey + '-01T00:00:00Z') - (Number(tzOffsetMin) || 0) * 60000;
  const y = +monthKey.slice(0, 4), m = +monthKey.slice(5, 7);
  const next = m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0');
  const endMs = Date.parse(next + '-01T00:00:00Z') - (Number(tzOffsetMin) || 0) * 60000;
  return { startMs, endMs };
}

// ---------- /session: короткоживущий токен + состояние устройства ----------
async function session(request, env) {
  const b = await request.json().catch(() => null);
  if (!b || !b.installId) return json({ ok: false, error: 'bad_request' }, 400);
  const id = String(b.installId).trim();
  if (!/^[A-Za-z0-9_\-]{6,64}$/.test(id)) return json({ ok: false, error: 'bad_install' }, 400);
  const pkg = String(b.package || 'com.dictapro.app');
  const purchases = Array.isArray(b.purchases) ? b.purchases.slice(0, 20) : [];

  let subRec = null;
  try { const raw = await env.STATE.get('sub:' + id); if (raw) subRec = JSON.parse(raw); } catch (e) {}
  if (!subRec) subRec = { plan: 'none', subUntilMs: null, updatedMs: 0 };
  let packsRec = null;
  try { const raw = await env.STATE.get('packs:' + id); if (raw) packsRec = JSON.parse(raw); } catch (e) {}
  if (!packsRec) packsRec = { hours: 0, seen: [] };

  const results = [];
  for (const p of purchases) {
    const productId = String(p.productId || '');
    const token = String(p.purchaseToken || '');
    if (!productId || !token) continue;
    if (productId.startsWith('pack_')) {
      const seenKey = 'pt:' + (await sha256hex(token)).slice(0, 16);
      const dup = (packsRec.seen || []).includes(seenKey) || !!(await env.STATE.get(seenKey));
      const v = await playVerify(env, pkg, productId, token, 'pack');
      const item = { productId, kind: 'pack', status: v.ok ? v.status : 'error', credited: false };
      if (v.ok && v.status === 'active' && !dup) {
        const h = PACK_HOURS[productId] || 0;
        if (h > 0) {
          const lotId = seenKey.slice(3);
          packsRec.hours = Math.round(((packsRec.hours || 0) + h) * 100) / 100;
          packsRec.seen = (packsRec.seen || []).concat([seenKey]).slice(-200);
          packsRec.lots = (packsRec.lots || []).concat([lotId]).slice(-200);
          packsRec.lotData = packsRec.lotData || {};
          packsRec.lotData[lotId] = {
            productId, totalMs: Math.round(h * 3600000), consumedMs: 0,
            state: 'active', creditedAt: Date.now(),
          };
          await env.STATE.put(seenKey, JSON.stringify({ i: id, p: productId, k: 'pack', lotId, at: Date.now() }));
          item.credited = true;
          item.hours = h;
          item.lotId = lotId;
        }
      }
      results.push(item);
    } else {
      const v = await playVerify(env, pkg, productId, token, 'sub');
      const tier = tierOfProduct(productId);
      const item = { productId, kind: 'sub', status: v.ok ? v.status : 'error', tier };
      if (v.ok) {
        subRec.status = v.status; subRec.statusMs = Date.now();
        try {
          const h16 = (await sha256hex(token)).slice(0, 16);
          await env.STATE.put('pt:' + h16, JSON.stringify({ i: id, p: productId, k: 'sub', at: Date.now() }));
        } catch (e) {}
      }
      if (v.ok && (v.status === 'active' || v.status === 'canceled_active' || v.status === 'grace_active') && tier !== 'none') {
        const until = v.expiryTime || 0;
        if (until > (subRec.subUntilMs || 0)) {
          subRec.plan = bestPlan(subRec.plan, tier);
          subRec.subUntilMs = until;
        }
        item.expiryTime = v.expiryTime || null;
      }
      results.push(item);
    }
  }
  // Коды активации (DICTA-*): одноразово на устройство; начисление на сервере.
  const codeList = [];
  if (b.code) codeList.push(String(b.code));
  if (Array.isArray(b.codes)) for (const c of b.codes.slice(0, 10)) codeList.push(String(c));
  for (const cRaw of codeList) {
    const codeStr = String(cRaw || '').trim();
    if (!codeStr) continue;
    const v = await verifyActivationCode(env, codeStr);
    if (!v.ok) {
      results.push({ kind: 'code', applied: false, error: v.error });
    } else {
      const codeHash = (await sha256hex(codeStr.toUpperCase())).slice(0, 16);
      const usedKey = 'cu:' + codeHash + ':' + id;
      const already = !!(await env.STATE.get(usedKey));
      if (already) {
        results.push({ kind: 'code', applied: false, reason: 'already', typeKey: v.typeKey });
      } else {
        if (v.kind === 'tier') {
          subRec.plan = bestPlan(subRec.plan, v.tier);
          const base = Math.max(subRec.subUntilMs || 0, Date.now());
          subRec.subUntilMs = base + v.days * 86400000;
          results.push({ kind: 'code', applied: true, typeKey: v.typeKey, tier: v.tier, days: v.days, expiresAtMs: subRec.subUntilMs });
        } else {
          packsRec.hours = Math.round(((packsRec.hours || 0) + v.hours) * 100) / 100;
          results.push({ kind: 'code', applied: true, typeKey: v.typeKey, packHours: v.hours });
        }
        await env.STATE.put(usedKey, String(Date.now()));
        subRec.updatedMs = Date.now();
        await env.STATE.put('sub:' + id, JSON.stringify(subRec));
        await env.STATE.put('packs:' + id, JSON.stringify(packsRec));
      }
    }
  }
  try {
    await env.STATE.put('dev:' + id, JSON.stringify(dev));
    if (!freeUsed) await env.STATE.put(freeKey, JSON.stringify({ usedMs: 0, updatedMs: nowMs }));
  } catch (e) {}

  if (purchases.length) {
    subRec.updatedMs = Date.now();
    await env.STATE.put('sub:' + id, JSON.stringify(subRec));
    await env.STATE.put('packs:' + id, JSON.stringify(packsRec));
  }

  // ---- Учёт минут: день по часовому поясу устройства, с замком на 20 часов ----
  const tz = Number.isFinite(Number(b.tzOffsetMin))
    ? Math.max(-840, Math.min(840, Math.round(Number(b.tzOffsetMin)))) : 180;
  const nowMs = Date.now();
  let dev = null;
  try { const raw = await env.STATE.get('dev:' + id); if (raw) dev = JSON.parse(raw); } catch (e) {}
  if (!dev || typeof dev !== 'object') dev = { firstSeenMs: nowMs };
  const computedDay = localDayKey(nowMs, tz);
  if (!dev.dayKey || (nowMs - (dev.dayKeyMs || 0)) > DAY_LOCK_MS) {
    dev.dayKey = computedDay;
    dev.dayKeyMs = nowMs;
  }
  dev.firstSeenMs = dev.firstSeenMs || nowMs;
  dev.lastSeenMs = nowMs;
  dev.tzOffsetMin = tz;
  if (b.ssaidHash) dev.ssaidHash = String(b.ssaidHash).slice(0, 64);
  if (b.platform) dev.platform = String(b.platform).slice(0, 20);
  if (b.appVer) dev.appVer = String(b.appVer).slice(0, 40);
  const recNum = Number(dev.rec) || 0;

  const freeKey = 'free:' + id + ':' + dev.dayKey;
  let freeUsed = 0;
  try { const raw = await env.STATE.get(freeKey); if (raw) freeUsed = Math.max(0, Number(JSON.parse(raw).usedMs) || 0); } catch (e) {}

  const monthKey = dev.dayKey.slice(0, 7);
  const trKey = 'tr:' + id + ':' + monthKey;
  let trUsed = 0;
  try { const raw = await env.STATE.get(trKey); if (raw) trUsed = Math.max(0, Number(JSON.parse(raw).usedMs) || 0); } catch (e) {}

  const curPlan = subRec.plan;
  const planTrMs = PLAN_TR_HOURS[curPlan] === null ? null
    : (PLAN_TR_HOURS[curPlan] ? PLAN_TR_HOURS[curPlan] * 3600000 : 0);
  const off = PLAN_OFFLINE[curPlan] || { capMs: 0, debtMs: 0 };
  const capMs = off.capMs;
  const debtMs = off.debtMs;
  const freeB = dayBoundsMs(dev.dayKey, tz);
  const trB = monthBoundsMs(monthKey, tz);
  const freeMandate = await signMandate(env, {
    v: 1, kid: MANDATE_KID, i: id, d: dev.dayKey,
    fa: FREE_DAILY_MS, fu: freeUsed, e: nowMs + MANDATE_TTL_MS, r: recNum,
  });
  const transMandate = planTrMs && planTrMs > 0 ? await signMandate(env, {
    v: 1, kid: MANDATE_KID, i: id, d: dev.dayKey, m: monthKey,
    ta: planTrMs, tu: trUsed, cap: capMs, debt: debtMs, e: nowMs + MANDATE_TTL_MS, r: recNum,
  }) : null;

  const nowSec = Math.floor(Date.now() / 1000);
  const token = await signSession(env, { i: id, p: subRec.plan, e: nowSec + TOKEN_TTL_SEC });
  const u = await readUsage(env, id);
  let inclHours = TIER_HOURS[subRec.plan] || 0;
  if (subRec.subUntilMs && subRec.subUntilMs < Date.now()) inclHours = 0;
  const inclLeftMs = Math.max(0, Math.round(inclHours * 3600000) - u.includedUsedMs);
  const refundedMs = Math.round(Number(packsRec.refundedMs) || 0);
  const packLeftMs = Math.max(0, Math.round((packsRec.hours || 0) * 3600000) - u.usedPackMs - refundedMs);
  return json({
    ok: true, token, ttlSec: TOKEN_TTL_SEC,
    plan: subRec.plan, subUntilMs: subRec.subUntilMs,
    subStatus: subRec.status || 'none', subStatusMs: subRec.statusMs || null,
    includedHours: inclHours, packsHours: packsRec.hours || 0,
    usage: u, balanceMs: inclLeftMs + packLeftMs,
    free: { allowanceMs: FREE_DAILY_MS, usedMs: freeUsed, resetAtMs: freeB.endMs, mandate: freeMandate },
    trans: { planHoursMs: planTrMs, usedMs: trUsed, capMs, debtMs, resetAtMs: trB.endMs, mandate: transMandate },
    results,
  });
}

// ---------- /usage: отчёт устройства о потраченных минутах ----------
async function usageReport(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  const ses = await verifySession(env, token);
  if (!ses) return json({ ok: false, error: 'unauthorized' }, 401);
  const id = String(ses.i || '');
  if (!/^[A-Za-z0-9_\-]{6,64}$/.test(id)) return json({ ok: false, error: 'bad_install' }, 400);

  const b = await request.json().catch(() => null);
  if (!b) return json({ ok: false, error: 'bad_request' }, 400);
  const reportId = String(b.reportId || '').trim();
  if (!/^[A-Za-z0-9_\-:.]{8,64}$/.test(reportId)) return json({ ok: false, error: 'bad_report' }, 400);

  // Ограничение частоты: 30 отчётов в минуту на устройство (грубо, по KV).
  const minuteKey = 'rl:' + id + ':' + Math.floor(Date.now() / 60000);
  const rl = Number(await env.STATE.get(minuteKey)) || 0;
  if (rl >= 30) return json({ ok: false, error: 'rate_limited' }, 429);
  try { await env.STATE.put(minuteKey, String(rl + 1), { expirationTtl: 120 }); } catch (e) {}

  const tz = Number.isFinite(Number(b.tzOffsetMin))
    ? Math.max(-840, Math.min(840, Math.round(Number(b.tzOffsetMin)))) : 180;
  const nowMs = Date.now();
  let dev = await readJson(env, 'dev:' + id);
  if (!dev || typeof dev !== 'object') dev = { firstSeenMs: nowMs };
  const computedDay = localDayKey(nowMs, tz);
  if (!dev.dayKey || (nowMs - (dev.dayKeyMs || 0)) > DAY_LOCK_MS) {
    dev.dayKey = computedDay;
    dev.dayKeyMs = nowMs;
  }
  dev.lastSeenMs = nowMs;
  dev.tzOffsetMin = tz;
  await env.STATE.put('dev:' + id, JSON.stringify(dev)).catch(() => {});

  const freeKey = 'free:' + id + ':' + dev.dayKey;
  const monthKey = dev.dayKey.slice(0, 7);
  const trKey = 'tr:' + id + ':' + monthKey;

  // Повтор отчёта: ничего не меняем и не начисляем.
  const repKey = 'rep:' + id + ':' + reportId;
  if (await env.STATE.get(repKey)) {
    const freeRec0 = (await readJson(env, freeKey)) || { usedMs: 0 };
    const trRec0 = (await readJson(env, trKey)) || { usedMs: 0 };
    return json({ ok: true, duplicate: true, free: { usedMs: Number(freeRec0.usedMs) || 0 }, trans: { usedMs: Number(trRec0.usedMs) || 0 } });
  }

  // Нормализация: отрицательное и невозможные скачки отбрасываем.
  const freeMs = clampInt(b.freeMs, 0, FREE_DAILY_MS);
  const transMs = clampInt(b.transMs, 0, 12 * 3600 * 1000);
  const clamped = (Number(b.freeMs) < 0 || Number(b.transMs) < 0);

  let freeUsed = 0, trUsed = 0;
  let freeChanged = false, trChanged = false;
  if (freeMs > 0) {
    const cur = (await readJson(env, freeKey)) || { usedMs: 0 };
    freeUsed = Math.min(FREE_DAILY_MS, (Number(cur.usedMs) || 0) + freeMs);
    await env.STATE.put(freeKey, JSON.stringify({ usedMs: freeUsed, updatedMs: nowMs }));
    freeChanged = true;
  } else {
    const cur = (await readJson(env, freeKey)) || { usedMs: 0 };
    freeUsed = Number(cur.usedMs) || 0;
  }
  if (transMs > 0) {
    const cur = (await readJson(env, trKey)) || { usedMs: 0 };
    trUsed = (Number(cur.usedMs) || 0) + transMs;
    await env.STATE.put(trKey, JSON.stringify({ usedMs: trUsed, updatedMs: nowMs }));
    trChanged = true;
  } else {
    const cur = (await readJson(env, trKey)) || { usedMs: 0 };
    trUsed = Number(cur.usedMs) || 0;
  }
  try { await env.STATE.put(repKey, '1', { expirationTtl: 7 * 24 * 3600 }); } catch (e) {}

  const subRec = (await readJson(env, 'sub:' + id)) || { plan: 'none' };
  const curPlan = subRec.plan;
  const planTrMs = PLAN_TR_HOURS[curPlan] === null ? null
    : (PLAN_TR_HOURS[curPlan] ? PLAN_TR_HOURS[curPlan] * 3600000 : 0);
  const off = PLAN_OFFLINE[curPlan] || { capMs: 0, debtMs: 0 };
  const freeB = dayBoundsMs(dev.dayKey, tz);
  const trB = monthBoundsMs(monthKey, tz);

  return json({
    ok: true,
    free: { allowanceMs: FREE_DAILY_MS, usedMs: freeUsed, resetAtMs: freeB.endMs },
    trans: { planHoursMs: planTrMs, usedMs: trUsed, capMs: off.capMs, debtMs: off.debtMs, resetAtMs: trB.endMs },
    clamped: clamped || undefined,
  });
}

async function readUsage(env, id) {
  const month = new Date().toISOString().slice(0, 7);
  let u = null;
  try { const raw = await env.STATE.get('usage:' + id); if (raw) u = JSON.parse(raw); } catch (e) {}
  if (!u || typeof u !== 'object') u = { month, includedUsedMs: 0, usedPackMs: 0 };
  if (u.month !== month) { u.month = month; u.includedUsedMs = 0; }
  u.includedUsedMs = Number(u.includedUsedMs) || 0;
  u.usedPackMs = Number(u.usedPackMs) || 0;
  return u;
}

function tierOfProduct(id) {
  const s = String(id).toLowerCase();
  if (s.indexOf('unlimited') >= 0) return 'unlimited';
  if (s.indexOf('assistant') >= 0) return 'assistant';
  if (s.indexOf('diary') >= 0) return 'diary';
  return 'none';
}
function bestPlan(a, b) {
  const rank = { none: 0, diary: 1, assistant: 2, unlimited: 3 };
  return (rank[b] || 0) > (rank[a] || 0) ? b : a;
}
async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  let out = '';
  for (const b of new Uint8Array(d)) out += b.toString(16).padStart(2, '0');
  return out;
}
function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

async function readJson(env, key) {
  try { const raw = await env.STATE.get(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

// Проверка токена сессии (формат v1.<b64url payload>.<b64url hmac>).
async function verifySession(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  try {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_KEY || ''),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    // signSession подписывает только payload (без префикса v1.) — проверяем так же.
    const ok = await crypto.subtle.verify('HMAC', key, b64uDecode(parts[2]),
      new TextEncoder().encode(parts[1]));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64uDecode(parts[1])));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload.e !== 'number' || payload.e < nowSec) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// Журнал событий по устройству: выдачи, списания, возвраты. Живёт 180 дней.
async function logEvent(env, id, obj) {
  try {
    const key = 'log:' + id + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
    await env.STATE.put(key, JSON.stringify(obj), { expirationTtl: 180 * 24 * 3600 });
  } catch (e) {}
}

// Возврат подтверждён: поднимаем номер отзыва, снимаем доступ, гасим остаток лота.
async function applyVoid(env, map, source) {
  const id = map.i;
  if (!id) return false;
  const dev = (await readJson(env, 'dev:' + id)) || {};
  dev.rec = (Number(dev.rec) || 0) + 1;
  dev.lastVoidMs = Date.now();
  await env.STATE.put('dev:' + id, JSON.stringify(dev));

  await logEvent(env, id, { t: 'void', source, productId: map.p || null, lotId: map.lotId || null, at: Date.now() });

  if (map.k === 'sub') {
    const sub = (await readJson(env, 'sub:' + id)) || {};
    sub.status = 'revoked';
    sub.statusMs = Date.now();
    sub.plan = 'none';
    sub.subUntilMs = 0;
    sub.revokedAt = Date.now();
    await env.STATE.put('sub:' + id, JSON.stringify(sub));
    return true;
  }

  if (map.k === 'pack') {
    const packs = (await readJson(env, 'packs:' + id)) || { hours: 0, seen: [] };
    const lotId = map.lotId;
    const lot = lotId && packs.lotData ? packs.lotData[lotId] : null;
    if (lot && lot.state === 'active') {
      const unused = Math.max(0, (Number(lot.totalMs) || 0) - (Number(lot.consumedMs) || 0));
      packs.refundedMs = Math.round((Number(packs.refundedMs) || 0) + unused);
      lot.state = 'refunded';
      lot.refundedMs = unused;
      lot.refundedAt = Date.now();
      await env.STATE.put('packs:' + id, JSON.stringify(packs));
      await logEvent(env, id, { t: 'refund_lot', lotId, unusedMs: unused, at: Date.now() });
    }
    return true;
  }
  return false;
}

// Сверка отозванных покупок в Google Play (страховка, если уведомление не пришло).
async function sweepVoided(env, days) {
  const pkg = 'com.dictapro.app';
  const tok = await playToken(env);
  const since = Date.now() - (Number(days) || 3) * 24 * 3600 * 1000;
  const url = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/'
    + encodeURIComponent(pkg) + '/purchases/voidedpurchases?startTime=' + since + '&maxResults=1000';
  const r = await fetch(url, { headers: { authorization: 'Bearer ' + tok } });
  if (!r.ok) return { ok: false, status: r.status };
  const j = await r.json().catch(() => ({}));
  const items = Array.isArray(j.voidedPurchases) ? j.voidedPurchases : [];
  let applied = 0, skipped = 0;
  for (const it of items) {
    const token = String(it.purchaseToken || '');
    if (!token) continue;
    const h16 = (await sha256hex(token)).slice(0, 16);
    const doneKey = 'void:' + h16 + ':' + (it.voidedTimeMillis || 0);
    if (await env.STATE.get(doneKey)) { skipped++; continue; }
    const map = await readJson(env, 'pt:' + h16);
    if (map && map.i) {
      if (await applyVoid(env, map, 'sweep')) applied++;
    }
    try { await env.STATE.put(doneKey, '1', { expirationTtl: 30 * 24 * 3600 }); } catch (e) {}
  }
  try {
    await env.STATE.put('sweep:last', JSON.stringify({ at: Date.now(), seen: items.length, applied, skipped }));
  } catch (e) {}
  return { ok: true, seen: items.length, applied, skipped };
}

async function signSession(env, payload) {
  const data = b64urlBytes(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_KEY || ''),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return 'v1.' + data + '.' + b64urlBytes(new Uint8Array(sig));
}


// ---------- Коды активации DICTA-* (совместимо с tools/gen_codes.py) ----------
const B32A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function b32decode(s) {
  let bits = 0, buf = 0;
  const out = [];
  for (const ch of String(s).toUpperCase()) {
    const v = B32A.indexOf(ch);
    if (v < 0) return null;
    buf = (buf << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 255); }
  }
  return new Uint8Array(out);
}
async function verifyActivationCode(env, raw) {
  try {
    if (!env.CODE_KEY) return { ok: false, error: 'no_key' };
    const s = String(raw).trim().toUpperCase();
    const m = s.match(/^([A-Z0-9]+)-([A-Z0-9_]+)-(.+)$/);
    if (!m) return { ok: false, error: 'format' };
    const app = m[1];
    const body = m[3].replace(/-/g, '');
    const nib = b32decode(body.slice(0, 12));
    const nsig = b32decode(body.slice(12, 20));
    if (!nib || !nsig || nib.length < 7 || nsig.length < 5) return { ok: false, error: 'format' };
    const payload = nib.slice(0, 7), sig = nsig.slice(0, 5);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.CODE_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const full = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload));
    for (let i = 0; i < 5; i++) if (full[i] !== sig[i]) return { ok: false, error: 'bad_sig' };
    if (app !== 'DICTA') return { ok: false, error: 'wrong_app' };
    const ver = payload[0], appc = payload[1], tc = payload[2];
    const expDays = (payload[3] << 8) | payload[4];
    const serial = (payload[5] << 8) | payload[6];
    if (ver !== 1 || appc !== 2) return { ok: false, error: 'version' };
    const tmap = { 1: ['tier', 'DIARY_MONTH', 'diary', 30], 2: ['tier', 'DIARY_YEAR', 'diary', 365],
      3: ['tier', 'ASSISTANT_MONTH', 'assistant', 30], 4: ['tier', 'ASSISTANT_YEAR', 'assistant', 365],
      5: ['tier', 'UNLIMITED_MONTH', 'unlimited', 30], 6: ['tier', 'UNLIMITED_YEAR', 'unlimited', 365],
      10: ['pack', 'PACK_1H', null, 1], 11: ['pack', 'PACK_10H', null, 10],
      12: ['pack', 'PACK_50H', null, 50], 13: ['pack', 'PACK_200H', null, 200] };
    const t = tmap[tc];
    if (!t) return { ok: false, error: 'type' };
    const expMs = expDays === 0xFFFF ? null : (Date.UTC(2026, 0, 1) + expDays * 86400000);
    if (t[0] === 'tier') return { ok: true, kind: 'tier', typeKey: t[1], tier: t[2], days: t[3], expMs, serial };
    return { ok: true, kind: 'pack', typeKey: t[1], hours: t[3], expMs, serial };
  } catch (e) { return { ok: false, error: 'ex:' + String(e).slice(0, 80) }; }
}

async function admin(request, env, url) {
  const key = request.headers.get('x-admin-key') || '';
  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ ok: false, error: 'forbidden' }, 403);
  if (url.pathname === '/admin/codes' && request.method === 'POST') {
    const b = await request.json();
    if (!b.code) return json({ ok: false, error: 'bad_request' }, 400);
    const code = String(b.code).trim().toUpperCase();
    const rec = {
      code, appId: b.appId || null, tier: b.tier || null,
      durationDays: b.durationDays ?? null, limit: b.limit ?? null,
      expiresAt: b.expiresAt ?? null, enabled: b.enabled !== false, note: b.note || null, used: {},
    };
    const prev = await env.CODES.get('code:' + code);
    if (prev && b.keepUsage !== false) {
      rec.used = (JSON.parse(prev).used) || {};
    }
    await env.CODES.put('code:' + code, JSON.stringify(rec));
    return json({ ok: true, saved: code, used: Object.keys(rec.used).length });
  }
  if (url.pathname === '/admin/codes' && request.method === 'GET') {
    const list = await env.CODES.list({ prefix: 'code:' });
    const items = [];
    for (const k of list.keys) {
      const v = await env.CODES.get(k.name);
      if (v) {
        const r = JSON.parse(v);
        items.push({ code: r.code, appId: r.appId, tier: r.tier, limit: r.limit, used: Object.keys(r.used || {}).length, expiresAt: r.expiresAt, enabled: r.enabled !== false });
      }
    }
    return json({ ok: true, items });
  }
  const m = url.pathname.match(/^\/admin\/codes\/(.+)$/);
  if (m && request.method === 'GET') {
    const v = await env.CODES.get('code:' + decodeURIComponent(m[1]).toUpperCase());
    if (!v) return json({ ok: false, error: 'not_found' });
    return json({ ok: true, record: JSON.parse(v) });
  }
  // task 102: тестовое/поддерживающее начисление ИИ-часов устройству.
  if (url.pathname === '/admin/credit' && request.method === 'POST') {
    const b = await request.json().catch(() => null);
    if (!b || !b.installId || !(Number(b.hours) > 0)) return json({ ok: false, error: 'bad_request' }, 400);
    const id = String(b.installId).trim();
    let packsRec = null;
    try { const raw = await env.STATE.get('packs:' + id); if (raw) packsRec = JSON.parse(raw); } catch (e) {}
    if (!packsRec) packsRec = { hours: 0, seen: [] };
    packsRec.hours = Math.round(((packsRec.hours || 0) + Number(b.hours)) * 100) / 100;
    packsRec.credits = (packsRec.credits || []).concat([{ at: Date.now(), h: Number(b.hours), note: String(b.note || '') }]).slice(-100);
    await env.STATE.put('packs:' + id, JSON.stringify(packsRec));
    return json({ ok: true, installId: id, packsHours: packsRec.hours });
  }
  // Ручной возврат пакета: гасим остаток лота (по умолчанию — последний активный).
  if (url.pathname === '/admin/refund' && request.method === 'POST') {
    const b = await request.json().catch(() => null);
    if (!b || !b.installId) return json({ ok: false, error: 'bad_request' }, 400);
    const id = String(b.installId).trim();
    const packs = await readJson(env, 'packs:' + id);
    if (!packs) return json({ ok: false, error: 'no_packs' });
    const lotId = b.lotId ? String(b.lotId) : '';
    let map = null;
    if (lotId && packs.lotData && packs.lotData[lotId]) {
      map = { i: id, k: 'pack', lotId, p: packs.lotData[lotId].productId };
    } else {
      const lots = (packs.lots || []).slice().reverse();
      for (const l of lots) {
        const lot = packs.lotData ? packs.lotData[l] : null;
        if (lot && lot.state === 'active') { map = { i: id, k: 'pack', lotId: l, p: lot.productId }; break; }
      }
    }
    if (!map) return json({ ok: false, error: 'no_active_lot' });
    await applyVoid(env, map, 'admin');
    return json({ ok: true, lotId: map.lotId });
  }
  // Ручное снятие подписки (например, при чарджбэке).
  if (url.pathname === '/admin/sub-revoke' && request.method === 'POST') {
    const b = await request.json().catch(() => null);
    if (!b || !b.installId) return json({ ok: false, error: 'bad_request' }, 400);
    await applyVoid(env, { i: String(b.installId).trim(), k: 'sub' }, 'admin');
    return json({ ok: true });
  }
  // Ручной запуск сверки возвратов.
  if (url.pathname === '/admin/sweep' && request.method === 'POST') {
    const r = await sweepVoided(env, Number(b_days(url)) || 3);
    return json(r);
  }
  if (url.pathname === '/admin/state' && request.method === 'GET') {
    const id = url.searchParams.get('installId') || '';
    if (!id) return json({ ok: false, error: 'bad_request' }, 400);
    let sub = null, packs = null;
    try { const raw = await env.STATE.get('sub:' + id); if (raw) sub = JSON.parse(raw); } catch (e) {}
    try { const raw = await env.STATE.get('packs:' + id); if (raw) packs = JSON.parse(raw); } catch (e) {}
    const u = await readUsage(env, id);
    let logs = [];
    try {
      const list = await env.STATE.list({ prefix: 'log:' + id + ':', limit: 30 });
      for (const k of list.keys.slice(-10)) {
        const v = await env.STATE.get(k.name);
        if (v) logs.push(JSON.parse(v));
      }
    } catch (e) {}
    return json({ ok: true, sub, packs, usage: u, logs });
  }
  return json({ ok: false, error: 'not_found' }, 404);
}

let _tok = { v: null, exp: 0 };
async function playToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (_tok.v && now < _tok.exp - 60) return _tok.v;
  const sa = JSON.parse(env.PLAY_SA_JSON);
  const header = b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64urlStr(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600, iat: now,
  }));
  const data = header + '.' + claims;
  const ck = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', ck, new TextEncoder().encode(data));
  const jwt = data + '.' + b64urlBytes(new Uint8Array(sig));
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt,
  });
  const j = await resp.json();
  if (!j.access_token) throw new Error('no access_token: ' + JSON.stringify(j).slice(0, 150));
  _tok = { v: j.access_token, exp: now + (j.expires_in || 3600) };
  return _tok.v;
}
function b64urlStr(s) { return b64urlBytes(new TextEncoder().encode(s)); }
function b64urlBytes(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const raw = atob(b64);
  const u = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i);
  return u.buffer;
}

// Общая проверка покупки в Google Play (используется /verify и /session).
async function playVerify(env, pkg, productId, purchaseToken, kindHint) {
  const tok = await playToken(env);
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + encodeURIComponent(pkg);
  const auth = { authorization: 'Bearer ' + tok };

  async function trySub() {
    const url = base + '/purchases/subscriptionsv2/tokens/' + encodeURIComponent(purchaseToken);
    const r = await fetch(url, { headers: auth });
    const j = await r.json().catch(() => ({}));
    return { r, j };
  }
  async function tryPack() {
    const url = base + '/purchases/products/' + encodeURIComponent(productId) + '/tokens/' + encodeURIComponent(purchaseToken);
    const r = await fetch(url, { headers: auth });
    const j = await r.json().catch(() => ({}));
    return { r, j };
  }

  let kind = kindHint;
  let r, j;
  if (kind === 'pack') { ({ r, j } = await tryPack()); }
  else if (kind === 'sub') { ({ r, j } = await trySub()); }
  else {
    ({ r, j } = await trySub());
    if (!r.ok && [400, 404, 410].indexOf(r.status) !== -1) {
      ({ r, j } = await tryPack());
      kind = 'pack';
    } else {
      kind = 'sub';
    }
  }
  if (!r.ok) return { ok: false, kind, httpStatus: r.status, detail: JSON.stringify(j).slice(0, 300) };
  const out = { ok: true, kind };
  if (kind === 'sub') {
    const st = j.subscriptionState || '';
    let norm = 'unknown';
    if (st === 'SUBSCRIPTION_STATE_ACTIVE') norm = 'active';
    else if (st === 'SUBSCRIPTION_STATE_CANCELED') norm = 'canceled_active';
    else if (st === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') norm = 'grace_active';
    else if (st === 'SUBSCRIPTION_STATE_ON_HOLD') norm = 'on_hold';
    else if (st === 'SUBSCRIPTION_STATE_PAUSED') norm = 'paused';
    else if (st === 'SUBSCRIPTION_STATE_EXPIRED') norm = 'expired';
    else if (st === 'SUBSCRIPTION_STATE_REVOKED') norm = 'revoked';
    out.status = norm;
    out.compatStatus = COMPAT_STATUS[norm] || 'unknown';
    out.rawStatus = st;
    const li = (j.lineItems && j.lineItems[0]) || null;
    out.expiryTime = li && li.expiryTime ? Date.parse(li.expiryTime) : null;
  } else {
    const ps = j.purchaseState;
    out.status = ps === 0 ? 'active' : 'refunded';
    out.rawStatus = String(ps);
    out.expiryTime = null;
  }
  return out;
}

async function verify(request, env) {
  const b = await request.json().catch(() => null);
  if (!b || !b.package || !b.productId || !b.purchaseToken) return json({ ok: false, error: 'bad_request' }, 400);
  const kindHint = b.kind === 'pack' ? 'pack' : (b.kind === 'sub' ? 'sub' : null);
  const v = await playVerify(env, b.package, b.productId, b.purchaseToken, kindHint);
  if (!v.ok) {
    return json({ ok: false, error: 'play_error', kind: v.kind, status: v.httpStatus, detail: v.detail });
  }
  // Старым сборкам отдаём совместимый код в status, точный — в statusExact.
  return json({ ...v, status: v.compatStatus || 'unknown', statusExact: v.status });
}
