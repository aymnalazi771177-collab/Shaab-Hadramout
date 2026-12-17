import { isAuthorized, tokenHash } from "../_auth.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store"
};
const json = (data, status = 200) => Response.json(data, { status, headers: CORS });

async function ensureTables(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS man_of_match_votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id INTEGER NOT NULL,
    fan_id INTEGER NOT NULL,
    player_id INTEGER NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(match_id, fan_id)
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS match_vote_settings (
    match_id INTEGER PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE, candidate_ids TEXT NOT NULL,
    opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL, visible INTEGER NOT NULL DEFAULT 1
  )`).run();
  const matchColumns = await env.DB.prepare("PRAGMA table_info(matches)").all();
  const names = new Set((matchColumns.results || []).map(x => x.name));
  if (!names.has("played_players_json")) await env.DB.prepare("ALTER TABLE matches ADD COLUMN played_players_json TEXT DEFAULT '[]'").run();
  if (!names.has("finished_at")) await env.DB.prepare("ALTER TABLE matches ADD COLUMN finished_at TEXT DEFAULT NULL").run();
}
async function currentFan(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const row = await env.DB.prepare(`SELECT f.id,f.active,s.expires_at FROM fan_sessions s
    JOIN fans f ON f.id=s.fan_id WHERE s.token_hash=? LIMIT 1`)
    .bind(await tokenHash(token)).first();
  return row && row.active && Date.parse(row.expires_at) > Date.now() ? row : null;
}
function participantIds(match) {
  try {
    const values = JSON.parse(match.played_players_json || "[]");
    return [...new Set((Array.isArray(values) ? values : []).map(Number).filter(x => Number.isInteger(x) && x > 0))];
  } catch { return []; }
}
const idsOf = value => participantIds({played_players_json:value});
const matchColumns = "id,status,played_players_json,finished_at,opponent,opponent_logo_url,home_logo_url,match_date";
async function settingsFor(env,id) {
  return await env.DB.prepare("SELECT * FROM match_vote_settings WHERE match_id=?").bind(id).first();
}
function pollWindow(match,setting) {
  const start = setting ? Number(setting.opens_at) : Date.parse(match.finished_at||"");
  const end = setting ? Number(setting.closes_at) : start + 86400000;
  const opened = match.status === "finished" && Number.isFinite(start) && Date.now() >= start;
  return {start,end,opened,closed:opened && (Date.now()>=end || (setting && !Number(setting.visible)))};
}
function candidateIds(match,setting) {
  const ids=participantIds(match);
  return setting?idsOf(setting.candidate_ids).filter(id=>ids.includes(id)):ids;
}
async function getPoll(env, match, fan, admin = false, setting = null) {
  const ids = candidateIds(match,setting);
  let players = [];
  if (ids.length) {
    const marks = ids.map(() => "?").join(",");
    const rows = await env.DB.prepare(`SELECT id,name,number,position,image_url FROM players WHERE position <> 'المدرب' AND id IN (${marks}) ORDER BY CAST(number AS INTEGER),id`).bind(...ids).all();
    players = rows.results || [];
  }
  const countsRows = await env.DB.prepare("SELECT player_id,COUNT(*) AS votes FROM man_of_match_votes WHERE match_id=? GROUP BY player_id").bind(match.id).all();
  const counts = new Map((countsRows.results || []).map(x => [Number(x.player_id), Number(x.votes)]));
  const totalVotes = players.reduce((sum,p)=>sum+(counts.get(Number(p.id))||0),0);
  const {start,end:endsAt,opened,closed} = pollWindow(match,setting);
  let myVote = null;
  if (fan) {
    myVote = await env.DB.prepare("SELECT player_id FROM man_of_match_votes WHERE match_id=? AND fan_id=?").bind(match.id, fan.id).first();
  }
  const showCounts = closed || admin || !!myVote;
  let winner = null;
  if (closed && players.length) {
    const ranked = players.map(p => ({...p, votes: counts.get(Number(p.id)) || 0})).sort((a,b) => b.votes-a.votes);
    if (ranked[0].votes > 0) winner = ranked.filter(p => p.votes === ranked[0].votes);
  }
  return {
    success: true,
    matchId: Number(match.id),
    opponent: match.opponent || "", opponent_logo_url:match.opponent_logo_url || "", home_logo_url:match.home_logo_url || "", match_date:match.match_date || "",
    managed: !!setting, visible: !!(setting && Number(setting.visible)),
    candidateIds: admin ? ids : undefined,
    displayUntil: setting && Number.isFinite(endsAt) ? new Date(endsAt+86400000).toISOString() : null,
    status: opened ? (closed ? "closed" : "open") : "not_open",
    opensAt: Number.isFinite(start) ? new Date(start).toISOString() : null,
    closesAt: Number.isFinite(endsAt) ? new Date(endsAt).toISOString() : null,
    players: players.map(p => ({...p, votes: showCounts ? (counts.get(Number(p.id)) || 0) : null})),
    totalVotes: showCounts ? totalVotes : null,
    myVote: myVote ? Number(myVote.player_id) : null,
    winner: winner ? winner.map(p => ({id:p.id,name:p.name,image_url:p.image_url,votes:p.votes})) : null,
    canVote: opened && !closed && !!fan && !myVote && players.length > 0
  };
}
export async function onRequestOptions() { return new Response(null, { status: 204, headers: CORS }); }
export async function onRequestGet({ request, env }) {
  try {
    await ensureTables(env);
    const url = new URL(request.url);
    if(url.searchParams.get("home")==="1") {
      const now=Date.now();
      const chosen=await env.DB.prepare(`SELECT s.match_id FROM match_vote_settings s JOIN matches m ON m.id=s.match_id
        WHERE s.visible=1 AND m.status='finished' AND s.opens_at<=? AND s.closes_at>? ORDER BY s.opens_at DESC,s.match_id DESC LIMIT 1`).bind(now,now-86400000).first();
      if(!chosen)return json({success:true,poll:null});
      const match=await env.DB.prepare("SELECT "+matchColumns+" FROM matches WHERE id=?").bind(chosen.match_id).first();
      const setting=await settingsFor(env,chosen.match_id);
      const poll=match&&setting&&Number(setting.visible)?await getPoll(env,match,null,false,setting):null;
      return json({success:true,poll:poll&&poll.players.length&&poll.status!=="not_open"?poll:null});
    }
    const id = Number(url.searchParams.get("match_id"));
    if (!Number.isInteger(id) || id < 1) return json({success:false,message:"رقم المباراة غير صحيح"},400);
    const match = await env.DB.prepare("SELECT "+matchColumns+" FROM matches WHERE id=?").bind(id).first();
    if (!match) return json({success:false,message:"المباراة غير موجودة"},404);
    const admin = url.searchParams.get("admin") === "1" && await isAuthorized(request, env, "matches");
    const fan = await currentFan(request, env);
    return json(await getPoll(env,match,fan,admin,await settingsFor(env,id)));
  } catch (error) {
    console.error("Man of match GET failed", error);
    return json({success:false,message:"تعذر تحميل تصويت رجل المباراة"},500);
  }
}
export async function onRequestPost({ request, env }) {
  try {
    await ensureTables(env);
    const body = await request.json();
    if(body.action==="configure")return await configurePoll(request,env,body);
    const fan = await currentFan(request, env);
    if (!fan) return json({success:false,message:"سجّل الدخول بحساب جمهور النادي للتصويت"},401);
    const matchId = Number(body.match_id), playerId = Number(body.player_id);
    if (!Number.isInteger(matchId) || matchId < 1 || !Number.isInteger(playerId) || playerId < 1) return json({success:false,message:"اختر لاعباً صحيحاً"},400);
    const match = await env.DB.prepare("SELECT "+matchColumns+" FROM matches WHERE id=?").bind(matchId).first();
    if (!match || match.status !== "finished" || !match.finished_at) return json({success:false,message:"التصويت لم يفتح لهذه المباراة بعد"},400);
    const setting=await settingsFor(env,matchId);
    const window=pollWindow(match,setting);
    if(!window.opened||window.closed)return json({success:false,message:"التصويت غير متاح حالياً"},400);
    if (!candidateIds(match,setting).includes(playerId)) return json({success:false,message:"اختر لاعباً من المرشحين"},400);
    // Recheck visibility, deadline, candidates and finished status in the actual insert.
    const now=Date.now();
    const result=await env.DB.prepare(`INSERT OR IGNORE INTO man_of_match_votes (match_id,fan_id,player_id)
      SELECT m.id,?,p.id FROM matches m JOIN players p ON p.id=? AND p.position<>'المدرب'
      WHERE m.id=? AND m.status='finished' AND EXISTS (SELECT 1 FROM json_each(m.played_players_json) WHERE CAST(value AS INTEGER)=p.id)
      AND (EXISTS (SELECT 1 FROM match_vote_settings s WHERE s.match_id=m.id AND s.visible=1 AND s.opens_at<=? AND s.closes_at>?
        AND EXISTS(SELECT 1 FROM json_each(s.candidate_ids) WHERE CAST(value AS INTEGER)=p.id))
        OR (NOT EXISTS(SELECT 1 FROM match_vote_settings WHERE match_id=m.id) AND m.finished_at=? AND ?>?))`)
      .bind(fan.id,playerId,matchId,now,now,match.finished_at,window.end,now).run();
    if(!result.meta?.changes){
      const prior=await env.DB.prepare("SELECT player_id FROM man_of_match_votes WHERE match_id=? AND fan_id=?").bind(matchId,fan.id).first();
      return json({success:false,message:prior?"سبق أن صوّت لهذه المباراة، ولا يمكن تغيير التصويت":"التصويت غير متاح حالياً"},prior?409:400);
    }
    return json({success:true,message:"تم تسجيل صوتك بنجاح، شكراً لمشاركتك"});
  } catch (error) {
    console.error("Man of match POST failed", error);
    return json({success:false,message:"تعذر تسجيل التصويت حالياً"},500);
  }
}



async function configurePoll(request,env,body) {
  if(!await isAuthorized(request,env,"matches"))return json({success:false,message:"لا تملك صلاحية إدارة المباريات"},403);
  const id=Number(body.match_id);
  if(!Number.isSafeInteger(id)||id<1)return json({success:false,message:"اختر مباراة صحيحة"},400);
  const match=await env.DB.prepare("SELECT "+matchColumns+" FROM matches WHERE id=?").bind(id).first();
  if(!match||match.status!=="finished")return json({success:false,message:"اعتمد نتيجة المباراة أولاً"},400);
  const now=Date.now(), previous=await settingsFor(env,id);
  if(body.operation==="hide"||body.operation==="close"){
    if(!previous)return json({success:false,message:"لا يوجد تصويت منشور"},400);
    await env.DB.prepare("UPDATE match_vote_settings SET visible=?,closes_at=MIN(closes_at,?) WHERE match_id=?")
      .bind(body.operation==="hide"?0:1,now,id).run();
    return json({success:true,message:body.operation==="hide"?"تم إيقاف التصويت وإخفاء البطاقة":"تم إغلاق التصويت وإظهار النتيجة"});
  }
  if(body.operation!=="publish")return json({success:false,message:"طلب غير صالح"},400);
  const hours=Number(body.hours), ids=[...new Set((Array.isArray(body.candidate_ids)?body.candidate_ids:[]).map(Number))];
  if(!Number.isInteger(hours)||hours<1||hours>72||!ids.length||ids.length>30||ids.some(x=>!Number.isSafeInteger(x)||x<1||!participantIds(match).includes(x)))
    return json({success:false,message:"حدد المرشحين المشاركين ومدة من ساعة إلى 72 ساعة"},400);
  const marks=ids.map(()=>"?").join(",");
  const players=await env.DB.prepare("SELECT id FROM players WHERE position<>'المدرب' AND id IN ("+marks+")").bind(...ids).all();
  if(players.results.length!==ids.length)return json({success:false,message:"أحد المرشحين غير متاح"},400);
  const oldVotes=await env.DB.prepare("SELECT DISTINCT player_id FROM man_of_match_votes WHERE match_id=?").bind(id).all();
  // Never remove previously recorded votes or silently exclude their candidates.
  if(oldVotes.results.some(row=>!ids.includes(Number(row.player_id))))return json({success:false,message:"لا يمكن استبعاد لاعب حصل على أصوات بالفعل"},409);
  // When updating a live/closed poll, preserve the original candidates as soon as a vote is recorded.
  if(previous&&oldVotes.results.length&&JSON.stringify([...ids].sort())!==JSON.stringify(idsOf(previous.candidate_ids).sort()))
    return json({success:false,message:"لا يمكن تغيير قائمة المرشحين بعد بدء التصويت"},409);
  const start=previous?Math.min(now,Number(previous.opens_at)):now;
  const packed=JSON.stringify(ids.sort((a,b)=>a-b));
  const saved=await env.DB.prepare(`INSERT INTO match_vote_settings(match_id,candidate_ids,opens_at,closes_at,visible)
    SELECT ?,?,?,?,1 WHERE NOT EXISTS(SELECT 1 FROM man_of_match_votes WHERE match_id=? AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE CAST(value AS INTEGER)=player_id))
    ON CONFLICT(match_id) DO UPDATE SET candidate_ids=excluded.candidate_ids,opens_at=excluded.opens_at,closes_at=excluded.closes_at,visible=1
    WHERE match_vote_settings.candidate_ids=excluded.candidate_ids OR NOT EXISTS(SELECT 1 FROM man_of_match_votes WHERE match_id=excluded.match_id)`)
    .bind(id,packed,start,now+hours*3600000,id,packed).run();
  if(!saved.meta?.changes)return json({success:false,message:"تغيرت الأصوات أثناء الحفظ؛ حدّث البيانات وحاول مجدداً"},409);
  return json({success:true,message:"تم تفعيل التصويت"});
}
