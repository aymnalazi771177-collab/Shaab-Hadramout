const KEY_PATTERN=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(jpg|png|webp|gif|mp4|webm|mov|mp3|m4a|ogg|wav|aac)$/i;
function mediaKey(value){
  if(typeof value!=="string")return "";
  const raw=value.trim();
  if(KEY_PATTERN.test(raw))return raw;
  try{
    const pathname=new URL(raw,"https://local.invalid").pathname;
    const match=pathname.match(/\/api\/media\/([^/]+)$/i);
    if(!match)return "";
    const key=decodeURIComponent(match[1]);
    return KEY_PATTERN.test(key)?key:"";
  }catch{return ""}
}

// Each check covers all places where a local asset can be reused, including
// hidden items, covers, JSON galleries, alert details, thumbnails and team logos.
const REFERENCES={
  news:'image_url content',news_images:'url',news_comments:'comment',
  ads:'image_url image_key target_url',carousel_slides:'image_url image_key content',
  club_gallery_albums:'cover_url cover_key',
  club_media:'media_url media_key thumbnail_url thumbnail_key description',
  club_archive_media:'media_url media_key description',club_anthems:'audio_url file_key description',
  club_legend_media:'media_url media_key',club_legends:'image_url image_key bio',
  club_reels:'media_url media_key thumbnail_url thumbnail_key caption',
  club_reel_items:'media_url media_key thumbnail_url thumbnail_key caption',
  players:'image_url bio',matches:'opponent_logo_url home_logo_url lineup_json played_players_json notes',
  transfers:'image_url details',league_standings:'logo_url',
  club_notifications:'details_json body',
  club_section_items:'image_url image_key media_url media_key images_json image_keys_json content',
  live_stream:'stream_url',club_history:'content achievements'
};
const CREATE_QUEUE=`CREATE TABLE IF NOT EXISTS club_media_cleanup (
  file_key TEXT PRIMARY KEY, ticket TEXT NOT NULL, queued_at INTEGER NOT NULL
)`;
function summary(){return {deleted:0,kept:0,pending:0,results:[]}}
async function release(env,keys,ticket){
  const list=JSON.stringify(keys);
  // Single snapshot for all sections, bound keys only. An unreadable table aborts the whole check.
  const checks=Object.entries(REFERENCES).map(([table,fields])=>{
    const match=fields.split(' ').map(c=>`instr(lower(coalesce(t."${c}",'')),substr(lower(k.value),1,36))>0`).join(' OR ');
    return `EXISTS (SELECT 1 FROM "${table}" AS t WHERE ${match})`;
  });
  const matches=await env.DB.prepare(`SELECT k.value AS file_key FROM json_each(?) AS k WHERE ${checks.join(' OR ')}`).bind(list).all();
  if(!matches.success||!Array.isArray(matches.results))throw Error('Incomplete media scan');
  const used=new Set(matches.results.map(x=>x.file_key));
  const unused=keys.filter(k=>!used.has(k));
  if(unused.length)await env.NEWS_MEDIA.delete(unused);
  // A delayed attempt must never clear a more recent retry.
  await env.DB.prepare('DELETE FROM club_media_cleanup WHERE ticket=? AND file_key IN (SELECT value FROM json_each(?))').bind(ticket,list).run();
  return {deleted:unused.length,kept:used.size,pending:0,results:keys.map(key=>({key,status:used.has(key)?'kept':'deleted'}))};
}
export async function deleteMediaIfUnreferenced(env,values=[]){
  const keys=[...new Set([values].flat(2).map(mediaKey).filter(Boolean))];
  const total=summary();
  if(!keys.length)return total;
  try{
    await env.DB.prepare(CREATE_QUEUE).run();
    const ticket=crypto.randomUUID();
    // Persist retry keys before first R2 operation, including bulk album removals.
    await env.DB.prepare(`INSERT OR REPLACE INTO club_media_cleanup(file_key,ticket,queued_at)
      SELECT value,?,? FROM json_each(?)`).bind(ticket,Date.now(),JSON.stringify(keys)).run();
    for(let i=0;i<keys.length;i+=250){
      const result=await release(env,keys.slice(i,i+250),ticket);
      total.deleted+=result.deleted;total.kept+=result.kept;
      total.results.push(...result.results);
    }
  }catch{
    total.pending=keys.length-total.deleted-total.kept;
    total.error='لم يكتمل التحقق من حذف الملفات من التخزين';
    console.warn('media cleanup pending',total.pending);
  }
  return total;
}
export async function retryMediaCleanup(env){
  const exists=await env.DB.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='club_media_cleanup'").first();
  if(!exists)return;
  // Re-check current references, never delete by age or bucket listing.
  const stale=await env.DB.prepare('SELECT file_key FROM club_media_cleanup WHERE queued_at<? ORDER BY queued_at LIMIT 150').bind(Date.now()-120000).all();
  if(stale.results.length)await deleteMediaIfUnreferenced(env,stale.results.map(o=>o.file_key));
}

export function notificationRefs(value){
  if(!value)return [];
  try{
    const details=JSON.parse(value);
    return [details?.cover_image,...(Array.isArray(details?.images)?details.images:[])];
  }catch{return []}
}
