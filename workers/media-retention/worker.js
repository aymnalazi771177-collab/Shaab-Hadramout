import {deleteMediaIfUnreferenced,retryMediaCleanup} from "../../functions/_media_cleanup.js";

async function cleanupExpiredReels(env){
  // Keep the existing 24-hour policy. Only collect the files of rows actually removed.
  const due="SELECT id FROM club_reel_items WHERE datetime(created_at)<=datetime('now','-24 hours') ORDER BY id ASC LIMIT 200";
  const ids=(await env.DB.prepare(due).all()).results.map(row=>row.id);
  const filter="SELECT value FROM json_each(?)";
  const batch=JSON.stringify(ids);
  const [groups, , expired,likes]=await env.DB.batch([
    env.DB.prepare(`SELECT DISTINCT group_id FROM club_reel_items WHERE id IN (${filter})`).bind(batch),
    env.DB.prepare(`DELETE FROM club_reels WHERE id IN (SELECT legacy_reel_id FROM club_reel_items WHERE id IN (${filter}))`).bind(batch),
    env.DB.prepare(`DELETE FROM club_reel_items WHERE id IN (${filter}) RETURNING media_key,media_url,thumbnail_key,thumbnail_url`).bind(batch),
    env.DB.prepare(`DELETE FROM club_reel_likes WHERE NOT EXISTS (SELECT 1 FROM club_reel_items i WHERE i.id=club_reel_likes.story_id)
      AND NOT EXISTS (SELECT 1 FROM club_reels r WHERE r.id=club_reel_likes.story_id)`)
  ]);
  const rows=expired.results;
  if(rows.length)await env.DB.prepare(`DELETE FROM club_reel_groups WHERE id IN (${filter})
    AND NOT EXISTS (SELECT 1 FROM club_reel_items WHERE group_id=club_reel_groups.id)`).bind(JSON.stringify(groups.results.map(r=>r.group_id))).run();
  const cleanup=await deleteMediaIfUnreferenced(env,rows.flatMap(item=>[item.media_key,item.media_url,item.thumbnail_key,item.thumbnail_url]));
  return {stories:rows.length,likes:likes.meta.changes,deleted:cleanup.deleted,kept:cleanup.kept,pending:cleanup.pending};
}
async function runCleanup(env){
  if(!env.DB||!env.NEWS_MEDIA)throw new Error("Missing DB or NEWS_MEDIA binding");
  const result=await cleanupExpiredReels(env);
  await retryMediaCleanup(env);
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
