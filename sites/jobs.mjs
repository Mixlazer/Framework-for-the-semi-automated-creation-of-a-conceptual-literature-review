import {Problem,corpus,locate,localized,putLinks,putPaper,readProject,saveSource,sourceOf,string,updateProject} from "./data.mjs";
import {auditReview,claimsFrom,groundedAnswer,items,modelRank,rank,retrieval,reviewFrom,selectBlocks} from "./knowledge.mjs";
import {argumentProfiles} from "./ontology.mjs";
import {generate} from "./model.mjs";
import {importHtml,lookup,neighbors} from "./scholar.mjs";

const SUPPORTED = new Set(["discover","research","build","answer","import"]);
const REVIEW_LIMIT = 12;
const STEP_LEASE_MS = 44_000;
const emptyRoute = {provider:"builtin"};
const show = (step,stage,progress) => ({step,public:{stage,progress}});

export async function enqueue(env,owner,id,kind,body) {
  if (!SUPPORTED.has(kind)) throw new Problem("Unknown job");
  const {state} = await readProject(env.DB,owner,id);
  const config = state.project;
  const search = config.settings.search||emptyRoute, verify = config.settings.verify||emptyRoute;
  const initialStage=["research","discover"].includes(kind)&&search.provider!=="builtin"?"plan":"queued";
  const work = {stage:"init",config,query:string(body.query||body.q,400),seed:string(body.seed,300),paper:string(body.paper,300)};
  if (work.seed) locate(state,work.seed);
  if (kind==="import") locate(state,work.paper);
  if (["build","answer"].includes(kind) && (verify.provider==="builtin"||!verify.model)) {
    throw new Problem("Configure a verification model in Settings");
  }
  if (kind==="build"&&!state.papers.some(p=>p.status==="include")) throw new Problem("Include at least one paper before building a review");
  if (kind==="answer"&&!work.query) throw new Problem("Enter a question");
  const row=await env.DB.prepare(
    "INSERT OR IGNORE INTO workspace_job(project,kind,status,data,work) VALUES(?,?,'queued',?,?) RETURNING id"
  ).bind(config.id,kind,JSON.stringify({stage:initialStage,progress:0}),JSON.stringify(work)).first();
  if (!row) throw new Problem("A job is already active for this project",409);
  return row.id;
}

export async function listJobs(db,id) {
  const result=await db.prepare("SELECT id,kind,status AS state,data FROM workspace_job WHERE project=? ORDER BY id DESC LIMIT 20").bind(id).all();
  return result.results.map(row=>({...row,data:JSON.parse(row.data)}));
}

function metadata(candidates) {
  return candidates.map(p=>({id:p.id,title:p.title,year:p.year,abstract:p.abstract?.slice(0,800)||""}));
}

async function discovery(env,owner,id,kind,work) {
  const {config,stage,query} = work, lang=config.language, question=localized(config,"question");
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
    if (!work.queries.length) work.queries=[work.seeds[0]?.title||question];
    return output("metadata","catalogs",18);
  }
  const keywords=question+" "+work.queries.join(" ");
  const publish=async (cap,withLinks=false)=>{
    const published=new Set(work.published||[]), baseline=new Set(work.baseline||[]);
    const {added,links}=await updateProject(env.DB,owner,id,state=>{
      const added=new Set(published), aliases=new Map(state.papers.map(p=>[p.id,p.id]));
      for (const paper of work.candidates) {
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
    work.candidates=rank(found.papers,keywords).slice(0,35);
    await publish(work.seed?0:10);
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
    work.candidates=rank([...byId.values()],keywords,linked).slice(0,38);
    if (!work.candidates.length&&work.warnings.length) throw new Problem("No scholarly catalog returned candidates",502);
    await publish(stage==="references"?13:16);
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
  const links=await publish(30,true);
  return {public:{added:work.added,links,warnings:work.warnings,modelIssue:work.modelIssue,progress:100},done:true};
}

async function analysisBuild(env,owner,id,work) {
  const {config,stage}=work, lang=config.language, question=localized(config,"question");
  const verify=config.settings.verify, search=config.settings.search?.provider==="api"?config.settings.search:verify;
  const read=await readProject(env.DB,owner,id);
  if (stage==="init") {
    const eligible=read.state.papers.filter(p=>corpus.has(p.status)).sort((a,b)=>Number(a.status==="external")-Number(b.status==="external"));
    if (!eligible.some(p=>p.status==="include")) throw new Problem("Include at least one paper before building a review");
    Object.assign(work,{ids:eligible.slice(0,REVIEW_LIMIT).map(p=>p.id),revision:read.state.project.revision,
      cursor:0,claims:[],notes:[],omitted:eligible.slice(REVIEW_LIMIT).map(p=>p.id),warnings:[],inspected:[]});
    return show("reading","extract",5);
  }
  if (read.state.project.revision!==work.revision) throw new Problem("The corpus changed during generation. Build it again.",409);
  if (stage==="reading") {
    if (work.cursor>=work.ids.length) {
      if (!work.claims.length) throw new Problem("No claims could be linked to verbatim source text. Import sources or paste excerpts.",409);
      work.cursor=0;
      work.accepted=[];
      return show("verify","verify",61);
    }
    const p=locate(read.state,work.ids[work.cursor++]);
    let source=await sourceOf(env.DB,id,p);
    if (p.arxiv && source.kind==="abstract") {
      try {
        const imported=await importHtml(p);
        // Keep a versioned immutable source so every generated anchor can be reopened.
        source=await saveSource(env.DB,owner,id,p.id,imported,work.revision);
        work.revision=source.projectRevision;
      } catch (error) {
        if (error instanceof Problem && error.status===409) throw error;
        work.warnings.push(p.id);
      }
    }
    if (!source.blocks.length) work.omitted.push(p.id);
    else {
      const blocks=selectBlocks(source.blocks,question);
      const raw=await generate(search,env,lang,"extract",{question,title:p.title,sourceKind:source.kind,blocks});
      work.claims.push(...claimsFrom(raw,p,{...source,blocks}));
      work.inspected.push(p.id);
    }
    return show("reading","extract",5+Math.round(work.cursor/work.ids.length*54));
  }
  if (stage==="verify") {
    const batch=work.claims.slice(work.cursor,work.cursor+7);
    if (!batch.length) {
      if (!work.accepted.length) throw new Problem("The verification model did not support any extracted claim",502);
      delete work.claims;
      return show("synthesize","synthesize",83);
    }
    const raw=await generate(verify,env,lang,"verify",{claims:batch});
    const verdicts=new Map(items(raw,"verdicts").map(v=>[v.id,v]));
    for (const {sourceText:_,...claim} of batch) {
      const row=verdicts.get(claim.id), status=["supported","uncertain","rejected"].includes(row?.status)?row.status:"uncertain";
      (status==="supported"?work.accepted:work.notes).push({...claim,status,reason:string(row?.reason,440)});
    }
    work.cursor+=batch.length;
    return show("verify","verify",61+Math.round(work.cursor/work.claims.length*19));
  }
  if (stage==="synthesize") {
    const raw=await generate(verify,env,lang,"synthesize",{question,claims:work.accepted,argumentProfiles:argumentProfiles(work.accepted)});
    work.review=reviewFrom(raw,work.accepted,config);
    delete work.accepted;
    return show("audit","audit",93);
  }
  const raw=await generate(verify,env,lang,"audit",{concepts:work.review.concepts,edges:work.review.edges,
    types:work.review.types||[],intro:work.review.intro});
  const result=auditReview(work.review,raw);
  await updateProject(env.DB,owner,id,state=>{
    if (state.project.revision!==work.revision) throw new Problem("The corpus changed during generation. Build it again.",409);
    state.reviews[lang]={...result,notes:work.notes,origin:"model",revision:work.revision,omitted:work.omitted,inspected:work.inspected};
  });
  return {done:true,public:{concepts:result.concepts.length,typedRelations:result.edges.filter(edge=>edge.predicate).length,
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
    RETURNING id,kind,work,data`).bind(now+STEP_LEASE_MS,key,id,now).first();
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
  } catch (error) {
    if (!(error instanceof Problem)) console.error("review-job",job.kind,error);
    const message=error instanceof Problem?error.message:"The research step failed";
    await env.DB.prepare(`UPDATE workspace_job SET status='failed',data=?,work='{}',lease_until=0,lease_key=NULL
        WHERE id=? AND lease_key=?`).bind(JSON.stringify({...prior,message}),job.id,key).run();
  }
}
