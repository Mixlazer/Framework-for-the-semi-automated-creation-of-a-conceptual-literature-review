import {Problem,ids,locate,localized,putLinks,putPaper,readProject,saveSource,sourceOf,string,updateProject} from "./data.mjs";
import {auditReview,claimsFrom,groundedAnswer,items,modelRank,rank,retrieval,reviewFrom,textParts,catalogs,reconcileConcepts,tokens} from "./knowledge.mjs";
import {auditPayload,conciseClaim,mergeReviews,synthesisGroups,termIndex,termLabels} from "./knowledge.mjs";
import {argumentProfiles} from "./ontology.mjs";
import {generate} from "./model.mjs";
import {importHtml,lookup,neighbors} from "./scholar.mjs";

const SUPPORTED = new Set(["discover","research","build","answer","import"]);
const targets = {title:3,topic:5,similar:1};
const titleKey = title => title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
const discoveryKeys = paper => [...ids(paper),"title:"+titleKey(paper.title)];
function titleMatches(papers,query) {
  const name=titleKey(query), words=[...new Set(tokens(name))];
  const exact=name && papers.find(p=>titleKey(p.title)===name);
  if (exact) return [exact];
  return papers.filter(p=>{
    const title=titleKey(p.title), terms=new Set(tokens(title));
    return name && (` ${title} `.includes(` ${name} `) ||
      (words.length && words.filter(word=>terms.has(word)).length/words.length>=.75));
  });
}
const STEP_LEASE_MS = 44_000;
const emptyRoute = {provider:"builtin"};

export async function enqueue(env,owner,id,kind,body) {
  if (!SUPPORTED.has(kind)) throw new Problem("Unknown job");
  const {state} = await readProject(env.DB,owner,id);
  const config = state.project;
  const search = config.settings.search||emptyRoute, verify = config.settings.verify||emptyRoute;
  const initialStage=["research","discover"].includes(kind)&&search.provider!=="builtin"?"plan":"queued";
  const work = {stage:"init",config,query:string(body.query||body.q,400),seed:string(body.seed,300),paper:string(body.paper,300)};
  if (body.intent) {
    if (kind!=="discover" || !Object.hasOwn(targets,body.intent)) throw new Problem("Invalid search");
    work.intent=body.intent;
    if (work.intent==="title" && !work.query) throw new Problem("Enter a paper title");
    if (work.intent==="similar") {
      work.query=locate(state,work.seed).title;
      work.automatic=body.automatic===true;
    } else work.seed="";
    if (work.intent==="topic") work.query="";
  }
  if (work.seed) locate(state,work.seed);
  if (kind==="import") locate(state,work.paper);
  if (["build","answer"].includes(kind) && (verify.provider==="builtin"||!verify.model)) {
    throw new Problem("Configure a verification model in Settings");
  }
  if (kind==="build"&&!state.papers.some(p=>p.status==="include")) throw new Problem("Include at least one paper before building a review");
  if (kind==="answer"&&!work.query) throw new Problem("Enter a question");
  const row=await env.DB.prepare(
    "INSERT OR IGNORE INTO workspace_job(project,kind,status,data,work) VALUES(?,?,'queued',?,?) RETURNING id"
  ).bind(config.id,kind,JSON.stringify({stage:initialStage,progress:0,intent:work.intent}),JSON.stringify(work)).first();
  if (!row) throw new Problem("A job is already active for this project",409);
  return row.id;
}

export async function listJobs(db,id) {
  const result=await db.prepare("SELECT id,kind,status AS state,data FROM workspace_job WHERE project=? ORDER BY id DESC LIMIT 20").bind(id).all();
  return result.results.map(row=>{
    const data=JSON.parse(row.data);
    return {...row,data,state:data.cancelled?"cancelled":row.state};
  });
}

export async function scheduleSimilar(env,owner,id) {
  const {state}=await readProject(env.DB,owner,id);
  const seed=state.pendingSimilar?.find(key=>locate(state,key).status==="external");
  if (!seed) return;
  let job;
  try {
    job=await enqueue(env,owner,id,"discover",{intent:"similar",seed,automatic:true});
  } catch (error) {
    if (error.status===409) return; // Finish the active job before processing another swipe.
    throw error;
  }
  await updateProject(env.DB,owner,id,draft=>{
    draft.pendingSimilar=draft.pendingSimilar.filter(key=>key!==seed);
  });
  return job;
}

function metadata(candidates) {
  return candidates.map(p=>({id:p.id,title:p.title,year:p.year,abstract:p.abstract?.slice(0,800)||""}));
}

async function discovery(env,owner,id,kind,work) {
  const {config,stage,query,intent} = work, lang=config.language;
  const question=intent==="similar" || intent==="title"?query:localized(config,"question");
  if (work.automatic && locate((await readProject(env.DB,owner,id)).state,work.seed).status!=="external") {
    return {done:true,public:{cancelled:true}};
  }
  const search=config.settings.search||emptyRoute;
  const output=(step,stage,progress)=>({step,public:{stage,progress,added:work.added||0,modelIssue:work.modelIssue}});
  const modelFailure=(stage,error)=>{
    if (!(error instanceof Problem)) throw error;
    work.modelIssue={stage,provider:search.provider,
      code:({401:"login_required",429:"quota"})[error.upstreamStatus]||"agent_error"};
  };
  if (stage==="init") {
    const {state}=await readProject(env.DB,owner,id);
    work.seeds=work.seed?[locate(state,work.seed)]:state.papers.filter(p=>p.status==="include").slice(0,2);
    if (intent==="title") work.seeds=[];
    if (intent) work.exclude=state.papers.flatMap(discoveryKeys);
    work.baseline=state.papers.map(p=>p.id);
    work.published=[];
    let planned=[];
    if (search.provider!=="builtin") {
      try {
        const out=await generate(search,env,lang,"plan",{question,query,seeds:work.seeds.map(p=>p.title)});
        planned=Array.isArray(out.queries)?out.queries.slice(0,3).map(q=>string(q,180)):[];
      } catch (error) { modelFailure("plan",error); }
    }
    work.queries=[...new Set([query,...planned].filter(Boolean))].slice(0,3);
    if (!work.queries.length) work.queries=[intent==="topic"?question:work.seeds[0]?.title||question];
    return output("metadata","catalogs",18);
  }
  const keywords=question+" "+work.queries.join(" ");
  const rankHits=(papers,linked=[])=>{
    if (!intent) return rank(papers,keywords,linked);
    const excluded=new Set(work.exclude);
    const candidates=papers.filter(p=>!discoveryKeys(p).some(key=>excluded.has(key)));
    if (intent==="title") return titleMatches(candidates,query);
    return rank(candidates,keywords);
  };
  const publish=async (cap,withLinks=false)=>{
    const published=new Set(work.published||[]), baseline=new Set(work.baseline||[]);
    const {added,links}=await updateProject(env.DB,owner,id,state=>{
      const added=new Set(published), aliases=new Map(state.papers.map(p=>[p.id,p.id]));
      if (work.automatic && locate(state,work.seed).status!=="external") return {added:[],links:0};
      const excluded=new Set(intent?state.papers.flatMap(discoveryKeys):[]);
      for (const paper of work.candidates) {
        if (intent) {
          if (added.size>=cap) break;
          const keys=discoveryKeys(paper);
          if (keys.some(key=>excluded.has(key))) continue;
          for (const key of keys) excluded.add(key);
        }
        if (state.papers.length>=400 || (added.size>=cap && !aliases.has(paper.id))) continue;
        const key=putPaper(state,paper);
        aliases.set(paper.id,key);
        if (!baseline.has(key)) added.add(key);
      }
      return {added:[...added],links:withLinks?putLinks(state,work.edges,aliases):0};
    });
    work.published=added;
    work.added=added.length;
    return links;
  };
  if (stage==="metadata") {
    const found=await lookup(work.queries,env);
    work.edges=[];
    work.warnings=found.warnings;
    work.candidates=rankHits(found.papers).slice(0,35);
    if (!intent) await publish(work.seed?0:10);
    if (work.seeds.length) return output("references","references",42);
    if (!work.candidates.length&&work.warnings.length) throw new Problem("No scholarly catalog returned candidates",502);
    return kind==="research"&&work.candidates.length?output("expand","follow",57):output("ranking","rank",82);
  }
  if (stage==="references" || stage==="expand") {
    const anchors=stage==="references"?work.seeds:work.candidates
      .filter(p=>p.arxiv||p.doi||p.openalex).filter(p=>!work.seeds.some(seed=>seed.id===p.id)).slice(0,2);
    const more=anchors.length?await neighbors(anchors,env):{papers:[],links:[],warnings:[]};
    work.edges.push(...more.links);
    work.warnings=[...new Set([...work.warnings,...more.warnings])];
    const byId=new Map([...more.papers,...work.candidates].map(p=>[p.id,p]));
    const linked=work.seed?work.edges.flatMap(e=>[e.source,e.target]):[];
    work.candidates=rankHits([...byId.values()],linked).slice(0,38);
    if (!work.candidates.length&&work.warnings.length) throw new Problem("No scholarly catalog returned candidates",502);
    if (!intent) await publish(stage==="references"?13:16);
    if (stage==="references"&&kind==="research"&&work.candidates.length) return output("expand","follow",57);
    return output("ranking","rank",82);
  }
  if (stage==="ranking" || stage==="final-ranking") {
    if (search.provider!=="builtin"&&work.candidates.length&&!work.modelIssue) {
      try {
        work.candidates=modelRank(
          await generate(search,env,lang,"rank",{question,papers:metadata(work.candidates)}),work.candidates,lang
        );
      } catch (error) { modelFailure("rank",error); }
    }
    return output("save","saveResults",95);
  }
  if (intent==="title") work.candidates=titleMatches(work.candidates,query);
  const links=await publish(targets[intent]||30,true);
  return {public:{added:work.added,links,warnings:work.warnings,modelIssue:work.modelIssue,progress:100},done:true};
}

async function analysisBuild(env,owner,id,work) {
  const {config,stage}=work, lang=config.language, question=localized(config,"question");
  const verify=config.settings.verify, search=config.settings.search?.provider==="api"?config.settings.search:verify;
  const read=await readProject(env.DB,owner,id);
  const detail=(step,stage,progress,checked,total,activity="")=>({step,public:{stage,progress,checked,total,activity}});
  const title=paper=>read.state.papers.find(p=>p.id===paper)?.title;
  const reading=()=>detail("reading","extract",5+Math.round(work.cursor/work.ids.length*44),
    work.cursor,work.ids.length,(title(work.ids[work.cursor])||"")+(work.part?" · "+(work.part+1)+"/"+work.partCount:""));
  const verifySize=work.claims?.length>54?14:7;
  const verifying=()=>detail("verify","verify",50+Math.round(work.cursor/work.claims.length*17),
    Math.ceil(work.cursor/verifySize),Math.ceil(work.claims.length/verifySize),title(work.claims[work.cursor]?.paper));
  const writing=()=>{
    const batch=work.groups[work.cursor]||[];
    return detail("synthesize","synthesize",68+Math.round(work.cursor/work.groups.length*19),
      work.cursor,work.groups.length,termIndex(batch).keys().next().value||title(batch[0]?.paper));
  };
  const checking=()=>detail("audit","audit",88+Math.round(work.cursor/work.drafts.length*10),
    work.cursor,work.drafts.length,work.drafts[work.cursor]?.concepts[0]?.title);
  if (stage==="init") {
    const eligible=read.state.papers.filter(p=>p.status==="include");
    if (!eligible.some(p=>p.status==="include")) throw new Problem("Include at least one paper before building a review");
    Object.assign(work,{ids:eligible.map(p=>p.id),revision:read.state.project.revision,
      cursor:0,part:0,blocks:0,parts:0,claims:[],notes:[],omitted:[],warnings:[],inspected:[]});
    return reading();
  }
  if (read.state.project.revision!==work.revision) throw new Problem("The corpus changed during generation. Build it again.",409);
  if (stage==="reading") {
    if (work.cursor>=work.ids.length) {
      if (!work.inspected.length) throw new Problem("No complete papers are available. Add full text and retry.",409);
      if (!work.claims.length) throw new Problem("No claims could be linked to verbatim source text.",409);
      work.cursor=0;
      work.accepted=[];
      return verifying();
    }
    const p=locate(read.state,work.ids[work.cursor]);
    let source=await sourceOf(env.DB,id,p,"",true);
    if (p.arxiv && source.kind!=="fulltext") {
      try {
        const imported=await importHtml(p);
        // Keep a versioned immutable source so every generated anchor can be reopened.
        source=await saveSource(env.DB,owner,id,p.id,imported,work.revision);
        work.revision=source.projectRevision;
      } catch (error) {
        if (error instanceof Problem && error.status===409) throw error;
      }
    }
    if (source.kind!=="fulltext" || !source.blocks.length) {
      work.omitted.push(p.id);
      work.warnings.push(p.id);
    } else {
      const parts=textParts(source.blocks), blocks=parts[work.part];
      const raw=await generate(search,env,lang,"extract",{question,title:p.title,sourceKind:source.kind,
        part:work.part+1,parts:parts.length,blocks});
      const seen=new Set(work.claims.filter(c=>c.paper===p.id).map(c=>c.quote));
      for (const claim of claimsFrom(raw,p,{...source,blocks})) {
        if (seen.has(claim.quote)) continue;
        seen.add(claim.quote);
        work.claims.push({...claim,id:p.id+":"+seen.size});
      }
      work.blocks+=blocks.length;
      work.parts++;
      work.partCount=parts.length;
      if (++work.part<parts.length) return reading();
      work.part=0;
      work.inspected.push(p.id);
    }
    work.cursor++;
    return reading();
  }
  if (stage==="verify") {
    const batch=work.claims.slice(work.cursor,work.cursor+verifySize);
    if (!batch.length) {
      if (!work.accepted.length) throw new Problem("The verification model did not support any extracted claim",502);
      work.groups=synthesisGroups(work.accepted);
      work.coverage={fullTexts:work.inspected.length,blocks:work.blocks,parts:work.parts,extracted:work.claims.length,supported:work.accepted.length,
        papers:new Set(work.accepted.map(c=>c.paper)).size,proposed:0};
      work.drafts=[];
      work.cursor=0;
      delete work.accepted;
      delete work.claims;
      return writing();
    }
    const passages=new Map(), claims=batch.map(c=>{
      if (!passages.has(c.sourceText)) passages.set(c.sourceText,String(passages.size+1));
      return {...conciseClaim(c),terms:c.terms,passage:passages.get(c.sourceText)};
    });
    const raw=await generate(verify,env,lang,"verify",{claims,passages:Object.fromEntries([...passages].map(([text,key])=>[key,text]))});
    const verdicts=new Map(items(raw,"verdicts").map(v=>[v.id,v]));
    for (const {sourceText:_,...claim} of batch) {
      const row=verdicts.get(claim.id), status=["supported","uncertain","rejected"].includes(row?.status)?row.status:"uncertain";
      claim.terms=termLabels(row).filter(t=>claim.terms?.includes(t));
      (status==="supported"?work.accepted:work.notes).push({...claim,status,reason:string(row?.reason,440)});
    }
    work.cursor+=batch.length;
    return verifying();
  }
  if (stage==="synthesize") {
    const batch=work.groups[work.cursor++];
    const raw=await generate(verify,env,lang,"synthesize",{question,claims:batch.map(conciseClaim),
      termIndex:Object.fromEntries(termIndex(batch)),argumentProfiles:argumentProfiles(batch)});
    const draft=reviewFrom(raw,batch,config,true);
    if (draft.concepts.length) {
      work.coverage.proposed+=draft.concepts.length;
      work.drafts.push(draft);
    }
    if (work.cursor<work.groups.length) return writing();
    if (!work.drafts.length) throw new Problem("No evidence-linked concepts were returned",502);
    work.cursor=0;
    return checking();
  }
  if (stage==="audit") {
    const draft=work.drafts[work.cursor];
    const raw=await generate(verify,env,lang,"audit",auditPayload(draft));
    work.drafts[work.cursor++]=auditReview(draft,raw,true);
    if (work.cursor<work.drafts.length) return checking();
    work.result=mergeReviews(work.drafts,config);
    if (work.drafts.filter(d=>d.concepts.length).length>1 && work.result.concepts.length>1) {
      work.catalogs=catalogs(work.result);
      work.cursor=0;
    }
    delete work.drafts;
  } else if (stage==="reconcile") {
    const entries=work.catalogs[work.cursor++];
    reconcileConcepts(work.result,entries,await generate(verify,env,lang,"reconcile",{question,entries}));
  }
  if (work.catalogs && work.cursor<work.catalogs.length) {
    return detail("reconcile","reconcile",98,work.cursor,work.catalogs.length,work.catalogs[work.cursor][0].title);
  }
  const result=work.result;
  const cited=new Set(result.concepts.flatMap(c=>c.evidence.map(e=>e.id)));
  result.termIndex=Object.fromEntries(termIndex(work.groups.flat()));
  result.supporting=work.groups.flat().filter(c=>!cited.has(c.id));
  result.coverage={...work.coverage,cited:cited.size};
  await updateProject(env.DB,owner,id,state=>{
    if (state.project.revision!==work.revision) throw new Problem("The corpus changed during generation. Build it again.",409);
    state.reviews[lang]={...result,notes:work.notes,origin:"model",revision:work.revision,omitted:work.omitted,inspected:work.inspected};
  });
  return {done:true,public:{concepts:result.concepts.length,coverage:result.coverage,typedRelations:result.edges.filter(edge=>edge.predicate).length,
    omitted:work.omitted.length,language:lang,sourceWarnings:work.warnings,progress:100}};
}

async function other(env,owner,id,kind,work) {
  const {state}=await readProject(env.DB,owner,id);
  if (kind==="import") {
    const p=locate(state,work.paper), source=await importHtml(p);
    await saveSource(env.DB,owner,id,p.id,source);
    return {done:true,public:{blocks:source.blocks.length,paper:p.id,progress:100}};
  }
  const data=await retrieval(env.DB,{...state,project:{...state.project,language:work.config.language}},work.query);
  const result=data.citations.length ? groundedAnswer(await generate(work.config.settings.verify,env,work.config.language,
    "answer",{question:work.query,sources:data.citations}),data) : {answer:"",citations:[]};
  return {done:true,public:{...result,q:work.query,language:work.config.language,progress:100}};
}

export async function tick(env,owner,id) {
  const key=crypto.randomUUID(), now=Date.now();
  const job=await env.DB.prepare(`UPDATE workspace_job SET status='running',lease_until=?,lease_key=?
    WHERE id=(SELECT id FROM workspace_job WHERE project=? AND status IN ('queued','running') AND lease_until<? ORDER BY id LIMIT 1)
    RETURNING id,kind,work,data`).bind(now+(env.android?180_000:STEP_LEASE_MS),key,id,now).first();
  if (!job) return;
  const work=JSON.parse(job.work), prior=JSON.parse(job.data);
  try {
    let result;
    if (["discover","research"].includes(job.kind)) result=await discovery(env,owner,id,job.kind,work);
    else if (job.kind==="build") result=await analysisBuild(env,owner,id,work);
    else result=await other(env,owner,id,job.kind,work);
    if (result.step) work.stage=result.step;
    const stages=prior.stages||[];
    if (prior.stage&&prior.stage!=="queued"&&stages.at(-1)!==prior.stage) stages.push(prior.stage);
    const current=result.public.stage;
    if (current&&stages.at(-1)!==current) stages.push(current);
    result.public={...prior,...result.public,stages};
    await env.DB.prepare(`UPDATE workspace_job SET status=?,data=?,work=?,lease_until=0,lease_key=NULL
       WHERE id=? AND lease_key=?`).bind(result.done?"done":"running",JSON.stringify(result.public),
      result.done?"{}":JSON.stringify(work),job.id,key).run();
    if (!result.done) return;
  } catch (error) {
    if (!(error instanceof Problem)) console.error("review-job",job.kind,error);
    const message=error instanceof Problem?error.message:"The research step failed";
    await env.DB.prepare(`UPDATE workspace_job SET status='failed',data=?,work='{}',lease_until=0,lease_key=NULL
        WHERE id=? AND lease_key=?`).bind(JSON.stringify({...prior,message,...(job.kind==="build"&&work.ids?.length===work.omitted?.length&&work.ids?.length?{code:"fulltext_required",sourceWarnings:work.omitted}:{})}),job.id,key).run();
  }
  await scheduleSimilar(env,owner,id);
}
