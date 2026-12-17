/**
 * 風格研究所｜PAYUNi 統一金流 UPP 2.0 中介（Cloudflare Worker）
 * 官網（GitHub Pages 靜態站）不能放金鑰，也收不到 PAYUNi 的 POST，所以由這支 Worker：
 *   POST /checkout  官網表單送來 → 加密成 UPP 訂單 → 自動送到 PAYUNi 付款頁
 *   POST /return    付款完成，PAYUNi 經瀏覽器 POST 回來（ReturnURL）→ 驗章解密 → 303 導回官網並帶結果
 *   POST /notify    PAYUNi 背景通知（NotifyURL，交易結果以這個為準）→ 驗章解密 → 記錄／轉發通知
 *   GET  /status    官網查訂單是否真的付款成功（有綁 KV 才有）
 *
 * 環境變數（Cloudflare 後台 → Worker → 設定 → 變數與密鑰）：
 *   PAYUNI_MERID     商店代號（一般變數）
 *   PAYUNI_HASHKEY   HashKey 32 碼（請設成「密鑰 Secret」）
 *   PAYUNI_HASHIV    HashIV 16 碼（請設成「密鑰 Secret」）
 *   PAYUNI_ENV       test＝測試環境 sandbox（預設）／prod＝正式
 *   SITE_PAGE        付款後導回的官網頁，預設 https://stylelab-tw.github.io/seminar-test.html
 *   PRICE            金額，預設 1
 *   PROD_DESC        商品說明，預設「實體講座報名（測試）」
 *   NOTIFY_WEBHOOK   （選填）付款成功時把報名資料 POST 過去，例如 Apps Script 做 LINE 通知
 *   NOTIFY_KEY       （選填，密鑰）跟 Apps Script 屬性 PAYUNI_NOTIFY_KEY 同一串，防止別人亂打通知
 * 綁定（選填）：KV 命名空間，變數名稱 ORDERS（存報名資料與付款狀態）
 */

const ALLOWED_ORIGINS = ['https://stylelab-tw.github.io'];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (req.method === 'POST' && url.pathname === '/checkout') return await checkout(req, env, url);
      if (req.method === 'POST' && url.pathname === '/return') return await onReturn(req, env);
      if (req.method === 'POST' && url.pathname === '/notify') return await onNotify(req, env, ctx);
      if (req.method === 'GET' && url.pathname === '/status') return await status(req, env, url);
      if (url.pathname === '/') return new Response('ok', { headers: { 'content-type': 'text/plain' } });
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.log('error', url.pathname, e && e.stack || e);
      if (url.pathname === '/notify') return new Response('ERROR', { status: 500 });
      return redirectToSite(env, { pay: 'error' });
    }
  },
};

/* ---------- 路由 ---------- */

async function checkout(req, env, url) {
  const f = await req.formData();
  const name = clean(f.get('name'), 40);
  const phone = clean(f.get('phone'), 30);
  const email = clean(f.get('email'), 120);
  if (clean(f.get('website'), 100)) return redirectToSite(env, { pay: 'error' }); // 機器人陷阱欄
  if (!name || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return redirectToSite(env, { pay: 'invalid' });

  const cfg = config(env);
  const orderNo = makeOrderNo();
  const origin = url.origin;
  const info = {
    MerID: cfg.merId,
    MerTradeNo: orderNo,
    TradeAmt: String(cfg.price),
    Timestamp: String(Math.floor(Date.now() / 1000)),
    ProdDesc: cfg.prodDesc,
    ReturnURL: origin + '/return',
    NotifyURL: origin + '/notify',
    BackURL: cfg.sitePage,
    UsrMail: email,
    Credit: '1',
  };
  if (env.ORDERS) {
    await env.ORDERS.put('order:' + orderNo, JSON.stringify({ orderNo, name, phone, email, amt: cfg.price, status: 'pending', createdAt: new Date().toISOString() }), { expirationTtl: 60 * 60 * 24 * 180 });
  }
  const encryptInfo = await encrypt(info, cfg.key, cfg.iv);
  const hashInfo = await hash(encryptInfo, cfg.key, cfg.iv);
  const fields = { MerID: cfg.merId, Version: '2.0', EncryptInfo: encryptInfo, HashInfo: hashInfo };
  const inputs = Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('');
  const html = `<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>前往付款…</title>
<style>body{font-family:-apple-system,"PingFang TC","Noto Sans TC",sans-serif;background:#F6F1EA;color:#48494B;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center}button{font:inherit;background:#48494B;color:#fff;border:0;border-radius:999px;padding:12px 28px;margin-top:12px}</style></head>
<body><form id="f" method="post" action="${cfg.endpoint}">${inputs}<p>正在前往統一金流付款頁…</p><noscript><button type="submit">前往付款</button></noscript><button type="submit" id="b" hidden>沒有跳轉？按這裡</button></form>
<script>document.getElementById('f').submit();setTimeout(function(){document.getElementById('b').hidden=false},2500);</script></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function onReturn(req, env) {
  const r = await readResult(req, env);
  if (!r) return redirectToSite(env, { pay: 'error' });
  const ok = r.Status === 'SUCCESS' && String(r.TradeStatus) === '1';
  if (ok && env.ORDERS) await markPaid(env, r);
  return redirectToSite(env, ok
    ? { pay: 'success', order: r.MerTradeNo || '', amt: r.TradeAmt || '' }
    : { pay: 'fail', order: r.MerTradeNo || '', msg: (r.Message || r.Status || '').slice(0, 60) });
}

async function onNotify(req, env, ctx) {
  const r = await readResult(req, env);
  if (!r) return new Response('FAIL', { status: 400 });
  const ok = r.Status === 'SUCCESS' && String(r.TradeStatus) === '1';
  console.log('notify', r.MerTradeNo, r.Status, r.TradeStatus);
  if (ok) {
    let order = null;
    if (env.ORDERS) order = await markPaid(env, r);
    if (env.NOTIFY_WEBHOOK && !(order && order.notified)) {
      const payload = Object.assign({ form: 'payuni_paid', key: env.NOTIFY_KEY || '', orderNo: r.MerTradeNo, tradeNo: r.TradeNo, amt: r.TradeAmt, card4: r.Card4No || '' }, order ? { name: order.name, phone: order.phone, email: order.email } : {});
      ctx.waitUntil(fetch(env.NOTIFY_WEBHOOK, { method: 'POST', body: new URLSearchParams(payload) }).then(async () => {
        if (order && env.ORDERS) { order.notified = true; await env.ORDERS.put('order:' + order.orderNo, JSON.stringify(order), { expirationTtl: 60 * 60 * 24 * 180 }); }
      }).catch(e => console.log('webhook error', e)));
    }
  }
  return new Response('SUCCESS', { headers: { 'content-type': 'text/plain' } });
}

async function status(req, env, url) {
  const origin = req.headers.get('origin');
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (origin && ALLOWED_ORIGINS.includes(origin)) headers['access-control-allow-origin'] = origin;
  const no = (url.searchParams.get('order') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 25);
  if (!env.ORDERS || !no) return new Response(JSON.stringify({ known: false }), { headers });
  const raw = await env.ORDERS.get('order:' + no);
  if (!raw) return new Response(JSON.stringify({ known: false }), { headers });
  const o = JSON.parse(raw);
  return new Response(JSON.stringify({ known: true, paid: o.status === 'paid' }), { headers });
}

/* ---------- 共用 ---------- */

function config(env) {
  const key = (env.PAYUNI_HASHKEY || '').trim();
  const iv = (env.PAYUNI_HASHIV || '').trim();
  const merId = (env.PAYUNI_MERID || '').trim();
  if (key.length !== 32 || iv.length !== 16 || !merId) throw new Error('PAYUNi 金鑰未設定或長度不對（HashKey 32 碼、HashIV 16 碼）');
  const prod = (env.PAYUNI_ENV || 'test') === 'prod';
  return {
    key, iv, merId,
    endpoint: prod ? 'https://api.payuni.com.tw/api/upp' : 'https://sandbox-api.payuni.com.tw/api/upp',
    sitePage: env.SITE_PAGE || 'https://stylelab-tw.github.io/seminar-test.html',
    price: parseInt(env.PRICE || '1', 10),
    prodDesc: env.PROD_DESC || '實體講座報名（測試）',
  };
}

async function readResult(req, env) {
  const cfg = config(env);
  const f = await req.formData();
  const enc = String(f.get('EncryptInfo') || '');
  const h = String(f.get('HashInfo') || '');
  if (!enc || !h) return null;
  if ((await hash(enc, cfg.key, cfg.iv)) !== h.toUpperCase()) { console.log('hash mismatch'); return null; }
  const r = await decrypt(enc, cfg.key, cfg.iv);
  if (r.MerID && r.MerID !== cfg.merId) { console.log('MerID mismatch'); return null; }
  return r;
}

async function markPaid(env, r) {
  const k = 'order:' + r.MerTradeNo;
  const raw = await env.ORDERS.get(k);
  const o = raw ? JSON.parse(raw) : { orderNo: r.MerTradeNo };
  if (o.status !== 'paid') {
    Object.assign(o, { status: 'paid', tradeNo: r.TradeNo, paidAmt: r.TradeAmt, paidAt: new Date().toISOString() });
    await env.ORDERS.put(k, JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 180 });
  }
  return o;
}

function redirectToSite(env, params) {
  const base = env.SITE_PAGE || 'https://stylelab-tw.github.io/seminar-test.html';
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== '' && v != null) u.searchParams.set(k, v);
  return new Response(null, { status: 303, headers: { location: u.toString(), 'cache-control': 'no-store' } });
}

function makeOrderNo() {
  const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/\D/g, '').slice(2, 14); // 台灣時間 yyMMddHHmmss
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(3)), b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return 'SEM' + d + rnd; // 21 碼
}

const clean = (v, n) => String(v || '').trim().slice(0, n);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- PAYUNi 加解密（AES-256-GCM＋SHA256，與官方 SDK 相同格式） ---------- */

const te = new TextEncoder();
const td = new TextDecoder();

function toQuery(obj) { // 等同 PHP http_build_query（空白轉 +）
  return Object.entries(obj).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))
    .replace(/[!'()*~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('&').replace(/%20/g, '+');
}
const b64 = u8 => btoa(String.fromCharCode(...u8));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hex = u8 => Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
const unhex = s => new Uint8Array(s.match(/../g).map(h => parseInt(h, 16)));

async function aesKey(key) {
  return crypto.subtle.importKey('raw', te.encode(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encrypt(obj, key, iv) {
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: te.encode(iv), tagLength: 128 }, await aesKey(key), te.encode(toQuery(obj))));
  const ct = out.slice(0, out.length - 16), tag = out.slice(out.length - 16);
  return hex(te.encode(b64(ct) + ':::' + b64(tag)));
}

async function decrypt(encHex, key, iv) {
  const s = td.decode(unhex(encHex.trim()));
  const i = s.indexOf(':::');
  const ct = unb64(s.slice(0, i)), tag = unb64(s.slice(i + 3));
  const buf = new Uint8Array(ct.length + tag.length); buf.set(ct); buf.set(tag, ct.length);
  const plain = td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: te.encode(iv), tagLength: 128 }, await aesKey(key), buf));
  return Object.fromEntries(new URLSearchParams(plain));
}

async function hash(encHex, key, iv) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(key + encHex + iv)))).toUpperCase();
}
