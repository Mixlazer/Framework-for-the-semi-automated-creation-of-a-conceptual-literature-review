import {Problem,activeReview,corpus,localized,sourceOf,string} from "./data.mjs";
import {finishOntology,proposedTypes,slug,typedTriplet} from "./ontology.mjs";

export const items = (value,key) => Array.isArray(value[key]) ? value[key].filter(x=>x && typeof x==="object"&&!Array.isArray(x)) : [];
const space = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu," ").trim();
const COMMON = new Set("the a an and of for from with into about are is does how what when which this that in on can will to и в на за как когда что для или из по это где какие такой можно ли чем при от у об о не до".split(" "));
export const tokens = value => (String(value).normalize("NFKC").toLowerCase().replaceAll("ё","е").match(/[\p{L}\p{N}]+/gu)||[])
  .filter(w=>w.length>=2&&!COMMON.has(w))
  .map(w=>/[а-я]/.test(w)&&w.length>=6?w.replace(/(иями|ами|ями|ыми|ими|ого|ему|иях|ях|ов|ев|ам|ом|ах|ая|яя|ые|ие|ий|ый|ое|ую|ей|ой|ия|ии|ию|а|я|ы|и|у|е)$/,""):
    w.length>4?w.replace(/s$/,""):w);
const overlap = (wordSet, target) => [...new Set(tokens(target))].filter(w=>wordSet.has(w)).length;
const summary = (p,lang) => p.summaries?.[lang] || p.abstract || p.summaries?.en || p.title;
const allowed = state => state.papers.filter(p=>corpus.has(p.status));

export function rank(papers, question, prioritized=[]) {
  const q = new Set(tokens(question));
  return [...papers].sort((a,b)=>prioritized.includes(a.id)===prioritized.includes(b.id)?
    overlap(q,b.title+" "+b.abstract)-overlap(q,a.title+" "+a.abstract):
    prioritized.includes(a.id)?-1:1);
}

export function modelRank(raw, candidates, lang) {
  const byId = new Map(candidates.map(p=>[p.id,p]));
  const known = new Set();
  const ordered = [];
  for (const row of items(raw,"papers")) {
    const paper = byId.get(row.id);
    if (!paper || known.has(paper.id)) continue;
    known.add(paper.id);
    const description=string(row.summary,620), reason=string(row.reason,420);
    if (description) paper.summaries={...paper.summaries,[lang]:description};
    if (reason) paper.triage={...paper.triage,[lang]:reason};
    ordered.push(paper);
  }
  return [...ordered,...candidates.filter(p=>!known.has(p.id))];
}

export function selectBlocks(blocks,question) {
  if (blocks.length<=8) return blocks;
  const q=new Set(tokens(question+" evaluation findings limitations conclusions methods"));
  const important=blocks.slice(1).map((b,i)=>[i+1,overlap(q,b.text)]).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([i])=>i);
  return [...new Set([0,...important,blocks.length-2,blocks.length-1])].sort((a,b)=>a-b).map(i=>blocks[i]);
}

export function claimsFrom(raw,paper,source) {
  const blocks=new Map(source.blocks.map(b=>[b.id,b])), unique=new Set(), claims=[];
  for (const row of items(raw,"claims")) {
    const block=blocks.get(row.block), quote=space(string(row.quote,900)), claim=string(row.claim,680);
    const words=quote.split(" ").length;
    if (!block || !claim || words<4 || words>25 || !space(block.text).includes(quote) || unique.has(quote)) continue;
    unique.add(quote);
    const triple=typedTriplet(row.triple);
    claims.push({id:paper.id+":"+(claims.length+1),paper:paper.id,block:block.id,
      kind:source.kind,url:block.url||source.url,quote,claim,sourceVersion:source.version,
      limits:string(row.limits,360),sourceText:block.text,...(triple?{triple}:{})});
    if (claims.length===3) break;
  }
  return claims;
}

export function reviewFrom(raw,claims,project) {
  const evidence=new Map(claims.map(c=>[c.id,c])), known=new Map(), edges=[], pairs=new Set();
  const types=proposedTypes(raw.types);
  const references = values => Array.isArray(values)?[...new Set(values.filter(id=>typeof id==="string"&&evidence.has(id)))]:[];
  for (const row of items(raw,"concepts").slice(0,22)) {
    const id=string(row.id,64), title=string(row.title,140), definition=string(row.definition,1800);
    const claims=references(row.claims);
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(id)||known.has(id)||!title||!definition||!claims.length) continue;
    const aliases=(Array.isArray(row.aliases)?row.aliases:[]).slice(0,10).map(a=>string(a,100)).filter(Boolean);
    const classId=slug(row.classId);
    known.set(id,{id,title,definition,detail:string(row.detail,1400),nuance:string(row.nuance,1100),aliases,evidence:claims.map(k=>evidence.get(k)),...(types.has(classId)?{classId}:{})});
  }
  for (const row of items(raw,"edges").slice(0,35)) {
    const a=known.get(row.source), b=known.get(row.target), label=string(row.label,120), predicate=slug(row.predicate);
    let refs=references(row.claims);
    const key=JSON.stringify([row.source,row.target,predicate]);
    if (!a||!b||a===b||!label||pairs.has(key)||!a.evidence.some(c=>refs.includes(c.id))||!b.evidence.some(c=>refs.includes(c.id))) continue;
    if (predicate) refs=refs.filter(id=>evidence.get(id).triple&&a.evidence.some(c=>c.id===id)&&b.evidence.some(c=>c.id===id));
    if (!refs.length) continue;
    pairs.add(key);
    edges.push({source:a.id,target:b.id,label,claims:refs,...(predicate?{predicate}:{})});
  }
  if (!known.size) throw new Problem("No evidence-linked concepts were returned",502);
  return {title:string(raw.title,180)||localized(project,"title"), intro:string(raw.intro,2400),
    concepts:[...known.values()],edges,types:[...types.values()]};
}

export function auditReview(review, raw) {
  const accepted=new Set(Array.isArray(raw.concepts)?raw.concepts.filter(x=>typeof x==="string"):[]);
  const edgeKey=e=>JSON.stringify([e.source,e.target,slug(e.predicate)]);
  const edges=new Set(items(raw,"edges").map(edgeKey));
  const pairKey=e=>JSON.stringify([e.source,e.target]);
  const pairCounts=new Map();
  for (const edge of review.edges) pairCounts.set(pairKey(edge),(pairCounts.get(pairKey(edge))||0)+1);
  const concepts=review.concepts.filter(c=>accepted.has(c.id));
  if (!concepts.length) throw new Problem("The audit could not confirm any synthesized concept",502);
  return finishOntology({...review,concepts,intro:string(raw.intro,2400),
    edges:review.edges.filter(e=>accepted.has(e.source)&&accepted.has(e.target)&&
      (edges.has(edgeKey(e))||pairCounts.get(pairKey(e))===1&&edges.has(edgeKey({...e,predicate:""}))))},raw);
}

export async function retrieval(db,state,query) {
  const language=state.project.language, review=activeReview(state);
  const papers=new Map(allowed(state).map(p=>[p.id,p]));
  const concepts=(review?.concepts||[]).filter(c=>c.evidence.some(e=>papers.has(e.paper)));
  const docs=new Map(), adjacency=new Map(), q=new Set(tokens(query));
  function link(a,b) {
    if (!adjacency.has(a)) adjacency.set(a,new Set());
    if (!adjacency.has(b)) adjacency.set(b,new Set());
    adjacency.get(a).add(b);
    adjacency.get(b).add(a);
  }
  for (const p of papers.values()) {
    docs.set(p.id,{type:"paper",id:p.id,title:p.title,text:summary(p,language),search: p.title+" "+summary(p,language)+" "+(p.authors||[]).join(" "),
      evidence:[{paper:p.id,kind:"summary",block:"summary",url:p.url,claim:summary(p,language).slice(0,450)}]});
  }
  for (const concept of concepts) {
    const key="concept:"+concept.id, evidence=concept.evidence.filter(e=>papers.has(e.paper));
    docs.set(key,{type:"concept",id:concept.id,title:concept.title,text:concept.definition,
      search:[concept.title,concept.definition,concept.detail,concept.nuance,...(concept.aliases||[])].join(" "),evidence});
    for (const item of evidence) link(key,item.paper);
  }
  for (const e of state.links) if (docs.has(e.source)&&docs.has(e.target)) link(e.source,e.target);
  for (const e of review?.edges||[]) {
    const a="concept:"+e.source, b="concept:"+e.target;
    if (docs.has(a)&&docs.has(b)&&(!e.claims?.length||
      [...docs.get(a).evidence,...docs.get(b).evidence].some(item=>e.claims.includes(item.id)))) link(a,b);
  }
  const sources=await db.prepare(`SELECT s.data,s.paper,s.digest FROM workspace_source s JOIN
      (SELECT paper,MAX(saved_at) AS latest FROM workspace_source WHERE project=? GROUP BY paper) latest
      ON latest.paper=s.paper AND latest.latest=s.saved_at WHERE s.project=? ORDER BY s.saved_at DESC,s.rowid DESC LIMIT 45`)
    .bind(state.project.id,state.project.id).all();
  const passages=[];
  for (const row of sources.results) {
    const paper=papers.get(row.paper);
    if (!paper) continue;
    const src=JSON.parse(row.data);
    const blocks=src.blocks.map(block=>({hits:overlap(q,block.text),block})).sort((a,b)=>b.hits-a.hits).slice(0,3);
    for (const {hits,block} of blocks) {
      if (!hits) continue;
      const words=block.text.split(" ");
      const index=Math.max(0,words.findIndex(w=>overlap(q,w)>0)-5);
      const quote=words.slice(index,index+24).join(" ");
      passages.push({hits,key:"passage:"+paper.id+"#"+block.id,
        data:{id:paper.id,type:"source",title:paper.title,text:quote,search:block.text,
          block:block.id,sourceVersion:row.digest,
          evidence:[{paper:paper.id,kind:src.kind,block:block.id,url:block.url||src.url,quote,claim:"",sourceVersion:row.digest}]}});
    }
  }
  for (const {key,data} of passages.sort((a,b)=>b.hits-a.hits).slice(0,35)) {
    docs.set(key,data);
    link(key,data.id);
  }
  const scores=new Map(), via=new Map(), material=new Map([...docs].map(([key,doc])=>[key,tokens(doc.search)]));
  const avg=Math.max(1,[...material.values()].reduce((n,words)=>n+words.length,0)/Math.max(1,docs.size));
  const frequencies=new Map([...q].map(w=>[w,[...material.values()].filter(words=>words.includes(w)).length]));
  for (const [key,words] of material) {
    let score=0;
    for (const [w,df] of frequencies) {
      const count=words.filter(term=>term===w).length;
      if (count) score+=Math.log(1+(docs.size-df+.5)/(df+.5))*2.2*count/(count+1.2*(.25+.75*words.length/avg));
    }
    if (score) scores.set(key,score);
  }
  const direct=[...scores].sort((a,b)=>b[1]-a[1]).slice(0,5);
  for (const [key,score] of direct) {
    for (const other of [...(adjacency.get(key)||[])].slice(0,14)) {
      if (score*.32>(scores.get(other)||0)) {
        scores.set(other,score*.32);
        via.set(other,key);
      }
    }
  }
  const ranked=[...scores].sort((a,b)=>b[1]-a[1]).slice(0,12);
  const matches=[],citations=[];
  for (const [key] of ranked) {
    const {search:_, evidence, ...result}=docs.get(key);
    matches.push({...result,via:via.get(key)||null});
    for (const record of evidence) {
      const duplicate=citations.findIndex(previous=>{
        if (previous.paper!==record.paper || previous.block!==record.block || previous.sourceVersion!==record.sourceVersion) return false;
        if (previous.claim===record.claim && (record.claim || previous.quote===record.quote)) return true;
        if (!record.block || !record.sourceVersion || Boolean(previous.claim)===Boolean(record.claim)) return false;
        const left=new Set(tokens(record.quote||"")), right=new Set(tokens(previous.quote||""));
        const shared=[...left].filter(word=>right.has(word)).length;
        return shared>0 && (shared===left.size && shared===right.size || shared>=Math.max(3,.75*Math.min(left.size,right.size)));
      });
      const title=papers.get(record.paper).title;
      if (duplicate>=0) {
        if (record.claim && !citations[duplicate].claim) citations[duplicate]={...record,n:citations[duplicate].n,title};
      } else if (citations.length<14) citations.push({...record,n:citations.length+1,title});
    }
  }
  return {matches,citations,method:"lexical+graph",warning:null};
}

export function groundedAnswer(raw, retrieved) {
  const answer=string(raw.answer,4200);
  const ids=new Set([...answer.matchAll(/\[(\d{1,3})\]/g)].map(m=>Number(m[1])));
  if (raw.insufficient===true && !ids.size && Array.isArray(raw.citations) && !raw.citations.length) return {answer:"",citations:[]};
  if (!ids.size || !Array.isArray(raw.citations) || raw.citations.some(n=>!ids.has(n)) ||
      [...ids].some(n=>!raw.citations.includes(n)||!retrieved.citations.some(e=>e.n===n))) {
    throw new Problem("The answer did not have valid references",502);
  }
  return {answer,citations:retrieved.citations.filter(e=>ids.has(e.n))};
}

export function markdown(state) {
  const ru=state.project.language==="ru", review=activeReview(state), valid=new Map(allowed(state).map(p=>[p.id,p]));
  const label = input=>String(input).replace(/[\r\n]/g," ").replace(/[\[\]<>\\]/g,"\\$&");
  const result=["# "+label(review?.title||localized(state.project,"title")),""];
  if (review?.stale) result.push("> "+(ru?"Корпус изменился после сборки.":"The corpus changed since this review was built."),"");
  if (review?.intro) result.push(review.intro,"");
  for (const term of review?.concepts||[]) {
    const entries=term.evidence.filter(e=>valid.has(e.paper));
    if (!entries.length) continue;
    result.push("## "+label(term.title),"",term.definition,"");
    if (term.detail) result.push(ru?"### Как это работает":"### How it works","",term.detail,"");
    if (term.nuance) result.push(ru?"### Нюансы и границы применимости":"### Distinctions and limits","",term.nuance,"");
    result.push(ru?"**Источники**":"**Sources**","");
    for (const e of entries) {
      result.push(`- [${label(valid.get(e.paper).title)}](<${e.url}>) · ${e.block} — ${e.claim}`);
      if (e.quote) result.push("  > "+e.quote);
    }
    result.push("");
  }
  if (review?.ontology&&!review.stale) {
    const entities=review.concepts.filter(c=>c.classId).map(({id,title,classId})=>({id,title,classId}));
    const relations=review.edges.filter(e=>e.predicate);
    result.push("## "+(ru?"Онтология":"Ontology"),"","```json",JSON.stringify({...review.ontology,entities,relations}),"```","");
  }
  result.push("## "+(ru?"Публикации":"Publications"),"");
  for (const p of valid.values()) result.push(`- [${label(p.title)}](<${p.url}>) · ${p.year||"—"}`);
  return result.join("\n")+"\n";
}

export async function sourcePairs(db,state,ids) {
  const papers=allowed(state).filter(p=>ids.includes(p.id));
  return Promise.all(papers.map(async p=>({paper:p,source:await sourceOf(db,state.project.id,p)})));
}
