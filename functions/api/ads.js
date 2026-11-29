import { isAuthorized } from "../_auth.js";
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store"
};
const json = (data, status = 200) => Response.json(data, { status, headers });
async function ensureTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS ads (id INTEGER PRIMARY KEY AUTOINCREMENT, slot INTEGER NOT NULL, advertiser_name TEXT NOT NULL, image_url TEXT NOT NULL, image_key TEXT NOT NULL DEFAULT '', target_url TEXT NOT NULL DEFAULT '', start_date TEXT NOT NULL, end_date TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)").run();
}
function validDate(value) {
  const text = String(value || "");
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(text)) return false;
  const date = new Date(text + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}
function validUrl(value, allowMedia = false) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  if (allowMedia && raw.startsWith("/api/media/")) return true;
  try { const url = new URL(raw); return url.protocol === "https:" || url.protocol === "http:"; } catch { return false; }
}
function cleanBody(body) {
  const slot = Number(body.slot), advertiser = String(body.advertiser_name || "").trim().slice(0, 140);
  const imageUrl = String(body.image_url || "").trim(), imageKey = String(body.image_key || "").trim();
  const target = String(body.target_url || "").trim();
  const start = String(body.start_date || ""), end = String(body.end_date || "");
  const active = body.active === true || body.active === 1 || body.active === "1" ? 1 : 0;
  if (![1,2,3].includes(slot)) throw new Error("اختر مساحة إعلانية صحيحة");
  if (!advertiser) throw new Error("اسم المعلن مطلوب");
  if (!validUrl(imageUrl, true)) throw new Error("رابط صورة الإعلان غير صحيح");
  if (!validDate(start) || !validDate(end) || end < start) throw new Error("حدد تاريخي بداية ونهاية صحيحين");
  if (target && !validUrl(target)) throw new Error("رابط الإعلان أو واتساب غير صحيح");
  return { slot, advertiser, imageUrl, imageKey, target, start, end, active };
}
export async function onRequestOptions() { return new Response(null, { status: 204, headers }); }
export async function onRequestGet({ request, env }) {
  try {
    await ensureTable(env);
    const adminView = new URL(request.url).searchParams.get("admin") === "1";
    if (adminView && !await isAuthorized(request, env, "ads")) return json({ success: false, message: "غير مصرح" }, 401);
    const sql = adminView
      ? "SELECT * FROM ads ORDER BY slot ASC, id DESC"
      : "SELECT id, slot, advertiser_name, image_url, target_url, start_date, end_date, active FROM ads WHERE active=1 AND date('now','+3 hours') BETWEEN start_date AND end_date ORDER BY slot ASC, id DESC";
    const result = await env.DB.prepare(sql).all();
    const ads = adminView ? (result.results || []) : (result.results || []).filter((item, index, all) => all.findIndex(other => Number(other.slot) === Number(item.slot)) === index);
    return json({ success: true, ads });
  } catch (error) {
    console.error("Ads GET failed", error);
    return json({ success: false, message: "تعذر تحميل الإعلانات" }, 500);
  }
}
export async function onRequestPost({ request, env }) {
  if (!await isAuthorized(request, env, "ads")) return json({ success: false, message: "غير مصرح" }, 401);
  try {
    await ensureTable(env);
    const data = cleanBody(await request.json());
    if (data.active) await env.DB.prepare("UPDATE ads SET active=0, updated_at=CURRENT_TIMESTAMP WHERE slot=?").bind(data.slot).run();
    const result = await env.DB.prepare("INSERT INTO ads (slot, advertiser_name, image_url, image_key, target_url, start_date, end_date, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(data.slot, data.advertiser, data.imageUrl, data.imageKey, data.target, data.start, data.end, data.active).run();
    return json({ success: true, id: result.meta.last_row_id }, 201);
  } catch (error) {
    return json({ success: false, message: error.message || "تعذر حفظ الإعلان" }, 400);
  }
}
export async function onRequestPut({ request, env }) {
  if (!await isAuthorized(request, env, "ads")) return json({ success: false, message: "غير مصرح" }, 401);
  try {
    await ensureTable(env);
    const id = Number(new URL(request.url).searchParams.get("id"));
    if (!Number.isInteger(id) || id < 1) return json({ success: false, message: "رقم الإعلان غير صحيح" }, 400);
    const previous = await env.DB.prepare("SELECT image_key FROM ads WHERE id=?").bind(id).first();
    if (!previous) return json({ success: false, message: "الإعلان غير موجود" }, 404);
    const data = cleanBody(await request.json());
    if (data.active) await env.DB.prepare("UPDATE ads SET active=0, updated_at=CURRENT_TIMESTAMP WHERE slot=? AND id<>?").bind(data.slot, id).run();
    const result = await env.DB.prepare("UPDATE ads SET slot=?, advertiser_name=?, image_url=?, image_key=?, target_url=?, start_date=?, end_date=?, active=?, updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(data.slot, data.advertiser, data.imageUrl, data.imageKey, data.target, data.start, data.end, data.active, id).run();
    if (result.meta.changes && previous.image_key && previous.image_key !== data.imageKey && env.NEWS_MEDIA) {
      try { await env.NEWS_MEDIA.delete(previous.image_key); } catch (error) { console.warn("Old ad image cleanup failed", error); }
    }
    return json({ success: true });
  } catch (error) {
    return json({ success: false, message: error.message || "تعذر تعديل الإعلان" }, 400);
  }
}
export async function onRequestDelete({ request, env }) {
  if (!await isAuthorized(request, env, "ads")) return json({ success: false, message: "غير مصرح" }, 401);
  try {
    await ensureTable(env);
    const id = Number(new URL(request.url).searchParams.get("id"));
    const row = await env.DB.prepare("SELECT image_key FROM ads WHERE id=?").bind(id).first();
    if (!row) return json({ success: false, message: "الإعلان غير موجود" }, 404);
    await env.DB.prepare("DELETE FROM ads WHERE id=?").bind(id).run();
    if (row.image_key && env.NEWS_MEDIA) {
      try { await env.NEWS_MEDIA.delete(row.image_key); } catch (error) { console.warn("Ad image cleanup failed", error); }
    }
    return json({ success: true });
  } catch (error) {
    return json({ success: false, message: "تعذر حذف الإعلان" }, 500);
  }
}
