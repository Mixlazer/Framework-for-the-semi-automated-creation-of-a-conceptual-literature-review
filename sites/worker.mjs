import assets from "virtual:assets";
import {Problem,activeReview,blocksFrom,createProject,decide,idOf,locate,projects,putPaper,readProject,
  saveSource,sourceOf,string,undo,updateProject,urlOf} from "./data.mjs";
import {enqueue,listJobs,scheduleSimilar,tick} from "./jobs.mjs";
import {markdown,retrieval} from "./knowledge.mjs";
import prompts from "../examples/cards.json" with {type:"json"};
import {fetchText,publicationData} from "./scholar.mjs";
import {catalog,generate,route} from "./model.mjs";
import {knownPaper} from "./scholar.mjs";

const CSP="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const SECURITY={"X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Content-Security-Policy":CSP,
  "Cache-Control":"no-store"};
const capabilities={hosted:true,nativeAgents:false,embeddings:["lexical"],autoPdf:false};
const json=(value,status=200)=>Response.json(value,{status,headers:SECURITY});
const ok=()=>json({ok:true});
const projectLanguage=value=>{
  if (!["ru","en"].includes(value)) throw new Problem("Invalid language");
  return value;
};
function publicState(state) {
  const {reviews:_,...exposed}=state;
  return {...exposed,decisions:state.decisions.map(({old_status,old_note:_note,...row})=>({...row,noteOnly:old_status===row.new_status})),review:activeReview(state)};
}

async function bodyOf(request) {
  if (request.headers.get("X-Review-Request")!=="1" || !/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type")||"")) {
    throw new Problem("Expected an authenticated application request",403);
  }
  if (!request.body) throw new Problem("Expected a JSON body");
  const reader=request.body.getReader(), chunks=[];
  let size=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>850_000) {
        await reader.cancel();
        throw new Problem("Request too large",413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try {
    const decoder=new TextDecoder();
    const raw=chunks.map(c=>decoder.decode(c,{stream:true})).join("")+decoder.decode();
    const data=JSON.parse(raw);
    if (!data || typeof data!=="object" || Array.isArray(data)) throw new Error("expected object");
    return data;
  } catch { throw new Problem("Invalid JSON body"); }
}

async function getApi(env,ctx,owner,path,query) {
  const requested=idOf(query.get("project")||"1");
  if (path==="/api/catalog") {
    const role=query.get("role")||"search";
    if (!["search","verify"].includes(role)) throw new Problem("Invalid role");
    const routing={};
    for (const field of ["provider","model","baseUrl","keyEnv"]) if (query.has(field)) routing[field]=query.get(field);
    const config=routing.provider?routing:(await readProject(env.DB,owner,requested)).state.project.settings[role]||{};
    return json(await catalog(config,env));
  }
  const tabs=path==="/api/state"?await projects(env.DB,owner):null;
  const features={...capabilities,cardPhotos:Boolean(env.REVIEW_CARD_API_KEY),...(env.android?{exportPicker:true}:{})};
  if (tabs && (query.get("home")==="1" || (!tabs.length && requested===1))) return json({project:null,projects:tabs,capabilities:features});
  const {state}=await readProject(env.DB,owner,tabs&&requested===1?tabs[0].id:requested);
  const id=state.project.id;
  switch (path) {
    case "/api/publications":
      return json(await publicationData(env,state.papers.filter(p=>p.status==="include"),p=>sourceOf(env.DB,id,p,"",true)));
    case "/api/state": {
      const active=await env.DB.prepare(`SELECT DISTINCT j.project FROM workspace_job j
        JOIN workspace_project p ON p.id=j.project WHERE p.owner=? AND j.status IN ('queued','running')`).bind(owner).all();
      const answer=await env.DB.prepare(`SELECT data FROM workspace_job WHERE project=? AND kind='answer' AND status='done'
        AND json_extract(data,'$.language')=? ORDER BY id DESC LIMIT 1`).bind(id,state.project.language).first();
      return json({...publicState(state),lastAnswer:answer?JSON.parse(answer.data):null,projects:tabs,capabilities:features,
        activeJobProjects:active.results.map(row=>row.project)});
    }
    case "/api/jobs": {
      const rows=await listJobs(env.DB,id);
      if (rows.some(j=>["queued","running"].includes(j.state))) ctx.waitUntil(tick(env,owner,id));
      return json(rows);
    }
    case "/api/source": {
      const p=locate(state,query.get("paper"));
      const source=await sourceOf(env.DB,id,p,query.get("version")||"");
      const block=query.get("block");
      const raw=query.get("offset")||"0";
      if (!/^-?\d+$/.test(raw)) throw new Problem("Invalid source offset");
      const offset=Math.min(source.blocks.length,Math.max(0,Number(raw)));
      return json({...source,blocks:block?source.blocks.filter(b=>b.id===block):source.blocks.slice(offset,offset+12),total:source.blocks.length,offset});
    }
    case "/api/search": return json(await retrieval(env.DB,state,string(query.get("q"),400)));
    case "/api/export": return new Response(markdown(state),{headers:{...SECURITY,"Content-Type":"text/markdown; charset=UTF-8",
      "Content-Disposition":'attachment; filename="index.md"'}});
    default: throw new Problem("Route not found",404);
  }
}
async function postApi(env,ctx,owner,path,body) {
  if (path==="/api/projects") {
    const title=string(body.title,150);
    if (!title) throw new Problem("Enter a project title");
    const language=projectLanguage(body.language), question=string(body.question,900)||title;
    const settings={search:route(body.search||{},env),verify:route(body.verify||{},env),embedding:"lexical"};
    return json({id:await createProject(env.DB,owner,{title,question,language,settings})});
  }
  const requested=idOf(body.project);
  const {state}=await readProject(env.DB,owner,requested);
  const id=state.project.id;
  switch (path) {
    case "/api/delete-project": {
      if (body.confirmTitle!==state.project.title) throw new Problem("Confirm the project title");
      const removed=await env.DB.prepare(`DELETE FROM workspace_project WHERE owner=? AND id=?
        AND NOT EXISTS (SELECT 1 FROM workspace_job WHERE project=? AND status IN ('queued','running'))`)
        .bind(owner,id,id).run();
      if (!removed.meta.changes) throw new Problem("Project is busy",409);
      return ok();
    }
    case "/api/slides": {
      const p=locate(state,string(body.paper,300)), source=await sourceOf(env.DB,id,p,"",true);
      const text=source.blocks.map(b=>b.text).join(" ").slice(0,12000);
      const lang=state.project.language;
      const guide=await generate(state.project.settings.verify,env,lang,"slides",{
        title:p.title,summary:p.summaries?.[lang]||p.abstract||p.summaries?.en||"",
        text,suggestedSlides:Math.min(14,5+Math.floor(text.length/200))
      });
      if(!Array.isArray(guide.slides)||guide.slides.length<5||guide.slides.length>14) throw new Problem("Expected 5 to 14 slides");
      return json(guide);
    }
    case "/api/photos": {
      const p=locate(state,string(body.paper,300)), slides=body.slides;
      if (!env.REVIEW_CARD_API_KEY || !Array.isArray(slides) || slides.length<5 || slides.length>14 ||
          !slides.every(s=>typeof s==="string" && s.trim() && s.length<=320)) throw new Problem("Invalid photo request");
      const result=await fetchText("https://api.openai.com/v1/images/generations",{
        method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+env.REVIEW_CARD_API_KEY},
        body:JSON.stringify({model:"gpt-image-2",size:"1536x1024",output_format:"webp",
          prompt:prompts.photos.replace("{columns}",slides.length>12?"4":"3")+JSON.stringify({title:p.title,slides})})
      },8_000_000,240_000);
      return json({image:JSON.parse(result).data[0].b64_json});
    }
    case "/api/settings": {
      const language=projectLanguage(body.language);
      if (body.embedding&&body.embedding!=="lexical") throw new Problem("The online edition uses lexical graph retrieval");
      const search=route(body.search||{},env), verify=route(body.verify||{},env);
      await updateProject(env.DB,owner,id,draft=>{
        draft.project.language=language;
        Object.assign(draft.project.settings,{search,verify,embedding:"lexical"});
      });
      return ok();
    }
    case "/api/decision": {
      const seed=string(body.paper,300);
      const similar=await updateProject(env.DB,owner,id,draft=>{
        const previous=locate(draft,seed).status;
        decide(draft,seed,body.status,string(body.note,2500));
        if (body.status!=="external" || previous===body.status || body.findSimilar!==true) return false;
        draft.pendingSimilar=[...new Set([...(draft.pendingSimilar||[]),seed])];
        return true;
      });
      if (!similar) return ok();
      const searchJob=await scheduleSimilar(env,owner,id);
      if (searchJob) ctx.waitUntil(tick(env,owner,id));
      return json({ok:true,searchJob,searchPending:!searchJob});
    }
    case "/api/cancel-search": {
      const result=await env.DB.prepare(`UPDATE workspace_job SET status='failed',
        data=json_set(data,'$.cancelled',1),work='{}',lease_key=NULL,lease_until=0
        WHERE id=? AND project=? AND kind='discover' AND status IN ('queued','running')
        AND json_extract(data,'$.intent') IS NOT NULL AND json_extract(data,'$.stage')!='saveResults'`)
        .bind(idOf(body.job),id).run();
      if (result.meta.changes) await scheduleSimilar(env,owner,id);
      return json({cancelled:result.meta.changes===1});
    }
    case "/api/undo":
      await updateProject(env.DB,owner,id,undo);
      return ok();
    case "/api/papers": {
      const paper=await knownPaper(body);
      return json({id:await updateProject(env.DB,owner,id,draft=>putPaper(draft,paper))});
    }
    case "/api/source": {
      const p=locate(state,string(body.paper,300)), value=string(body.text,260001);
      if (value.length>260000) throw new Problem("Source exceeds 260000 characters");
      if (!value) throw new Problem("Enter the source text");
      const url=urlOf(string(body.url,900)||p.url).href;
      await saveSource(env.DB,owner,id,p.id,{kind:body.fullText===true?"fulltext":"excerpt",url,blocks:blocksFrom(value)});
      return ok();
    }
    case "/api/jobs": {
      const job=await enqueue(env,owner,id,body.kind,body);
      ctx.waitUntil(tick(env,owner,id));
      return json({id:job});
    }
    default: throw new Problem("Route not found",404);
  }
}

export default {
  async fetch(request,env,ctx) {
    const url=new URL(request.url);
    const path=url.pathname;
    if (!path.startsWith("/api/")) {
      const key=path==="/"?"/index.html":path;
      const asset=Object.hasOwn(assets,key)?assets[key]:null;
      return asset ? new Response(asset.content,{headers:{...SECURITY,"Content-Type":asset.type}}):
        new Response("Not found",{status:404,headers:SECURITY});
    }
    try {
      const owner=request.headers.get("oai-authenticated-user-id");
      if (!owner || owner.length>180) throw new Problem("Sign in to open your research workspace",401);
      if (!env.DB) throw new Problem("The research database is unavailable",503);
      const origin=request.headers.get("Origin");
      if (origin && origin!==url.origin) throw new Problem("Cross-origin requests are blocked",403);
      if (request.method==="GET") return await getApi(env,ctx,owner,path,url.searchParams);
      if (request.method==="POST") return await postApi(env,ctx,owner,path,await bodyOf(request));
      return json({error:"Method not allowed"},405);
    } catch (error) {
      if (error instanceof Problem) return json({error:error.message,code:error.code},error.status);
      console.error("review-request",path,error);
      return json({error:"The application request failed"},500);
    }
  },
};
