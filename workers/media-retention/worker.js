const KEY_PATTERN=/^[a-f0-9-]{36}\.(jpg|png|webp|gif|mp4|webm|mov|mp3|m4a|ogg|wav|aac)$/i;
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
const REFERENCE_COLUMNS=[
  ["news","image_url"],["news_images","url"],
  ["ads","image_url"],["ads","image_key"],
  ["carousel_slides","image_url"],["carousel_slides","image_key"],
  ["club_gallery_albums","cover_url"],["club_gallery_albums","cover_key"],
  ["club_media","media_url"],["club_media","media_key"],["club_media","thumbnail_url"],["club_media","thumbnail_key"],
  ["club_archive_media","media_url"],["club_archive_media","media_key"],
  ["club_anthems","audio_url"],["club_anthems","file_key"],
  ["club_legend_media","media_url"],["club_legend_media","media_key"],
  ["club_legends","image_url"],["club_legends","image_key"],
  ["club_reels","media_url"],["club_reels","media_key"],["club_reels","thumbnail_url"],["club_reels","thumbnail_key"],
  ["club_reel_items","media_url"],["club_reel_items","media_key"],["club_reel_items","thumbnail_url"],["club_reel_items","thumbnail_key"],
  ["players","image_url"],["matches","opponent_logo_url"],["matches","home_logo_url"],
  ["transfers","image_url"],["club_section_items","image_url"],["club_section_items","image_key"],
  ["club_section_items","media_url"],["club_section_items","media_key"],["club_section_items","images_json"],["club_section_items","image_keys_json"]
];
async function deleteMediaIfUnreferenced(env,values){
  const keys=[...new Set(values.map(mediaKey).filter(Boolean))];
  const results={deleted:0,kept:0,errors:[]};
  for(const key of keys){
    let referenced=false;
    for(const [table,column] of REFERENCE_COLUMNS){
      try{
        const row=await env.DB.prepare('SELECT 1 AS found FROM "'+table+'" WHERE instr(CAST("'+column+'" AS TEXT), ?) > 0 LIMIT 1').bind(key).first();
        if(row){referenced=true;break;}
      }catch(error){
        const message=String(error?.message||error);
        if(/no such table|no such column/i.test(message))continue;
        throw error;
      }
    }
    if(referenced){results.kept++;continue;}
    await env.NEWS_MEDIA.delete(key);
    if(await env.NEWS_MEDIA.head(key))throw new Error("R2 object still exists after delete: "+key);
    results.deleted++;
  }
  return results;
}
async function cleanupExpiredReels(env){
  const expired=await env.DB.prepare("SELECT id,group_id,legacy_reel_id,media_key,media_url,thumbnail_key,thumbnail_url FROM club_reel_items WHERE datetime(created_at) <= datetime('now','-24 hours') ORDER BY id ASC LIMIT 200").all();
  const rows=expired.results||[];
  let deletedItems=0,deletedGroups=0,deletedMedia=0,keptMedia=0;
  for(const item of rows){
    const deletes=[
      env.DB.prepare("DELETE FROM club_reel_likes WHERE story_id=?").bind(item.id),
      env.DB.prepare("DELETE FROM club_reel_items WHERE id=?").bind(item.id)
    ];
    if(item.legacy_reel_id)deletes.push(env.DB.prepare("DELETE FROM club_reels WHERE id=?").bind(item.legacy_reel_id));
    await env.DB.batch(deletes);
    deletedItems++;
    const cleanup=await deleteMediaIfUnreferenced(env,[item.media_key,item.media_url,item.thumbnail_key,item.thumbnail_url]);
    deletedMedia+=cleanup.deleted;
    keptMedia+=cleanup.kept;
    const group=await env.DB.prepare("SELECT legacy_reel_id FROM club_reel_groups WHERE id=?").bind(item.group_id).first();
    const remaining=await env.DB.prepare("SELECT COUNT(*) AS n FROM club_reel_items WHERE group_id=?").bind(item.group_id).first();
    if(group && Number(remaining?.n||0)===0){
      await env.DB.prepare("DELETE FROM club_reel_groups WHERE id=?").bind(item.group_id).run();
      if(group.legacy_reel_id)await env.DB.prepare("DELETE FROM club_reels WHERE id=?").bind(group.legacy_reel_id).run();
      deletedGroups++;
    }
  }
  const orphanLikes=await env.DB.prepare("DELETE FROM club_reel_likes WHERE NOT EXISTS (SELECT 1 FROM club_reel_items i WHERE i.id=club_reel_likes.story_id) AND NOT EXISTS (SELECT 1 FROM club_reels r WHERE r.id=club_reel_likes.story_id)").run();
  const deletedOrphanLikes=Number(orphanLikes.meta?.changes||0);
  return {expiredItemsFound:rows.length,deletedItems,deletedGroups,deletedMedia,keptMedia,deletedOrphanLikes};
}
async function runCleanup(env){
  if(!env.DB||!env.NEWS_MEDIA)throw new Error("Missing DB or NEWS_MEDIA binding");
  const result=await cleanupExpiredReels(env);
  console.log("Shaab Hadramout retention cleanup",JSON.stringify(result));
  return result;
}
export default {
  async scheduled(controller,env,ctx){
    ctx.waitUntil(runCleanup(env));
  },
  async fetch(){
    return new Response("Shaab Hadramout media retention worker is active.");
  }
};
