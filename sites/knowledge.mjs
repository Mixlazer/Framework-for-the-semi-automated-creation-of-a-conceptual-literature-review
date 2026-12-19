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

function partition(rows,limit,cost) {
  const groups=[];
  let group=[],size=0;
  for (const row of rows) {
    const n=cost(row);
    if (group.length && size+n>limit) {
      groups.push(group);
      group=[];
      size=0;
    }
    group.push(row);
    size+=n;
  }
  if (group.length) groups.push(group);
  return groups;
}

export const textParts=blocks=>partition(blocks,24000,b=>b.text.length+b.id.length+48);

export function catalogs(review) {
  const rows=review.concepts.map(({id,title,classId,aliases,definition})=>({id,title,classId,aliases,definition}));
  return partition(rows.sort((a,b)=>a.title.localeCompare(b.title)),36000,c=>JSON.stringify(c).length);
}

export function reconcileConcepts(review,catalog,raw) {
  const allowed=new Set(catalog.map(c=>c.id)), mapping=new Map();
  const byId=new Map(review.concepts.map(c=>[c.id,c]));
  for (const {ids} of items(raw,"groups")) {
    if (!Array.isArray(ids)||ids.length<2||new Set(ids).size!==ids.length||
      !ids.every(id=>allowed.has(id)&&byId.has(id)&&!mapping.has(id))) continue;
    const entries=ids.map(id=>byId.get(id)), first=entries[0];
    if (entries.some(c=>c.classId!==first.classId)||
      review.edges.some(e=>ids.includes(e.source)&&ids.includes(e.target))) continue;
    first.aliases=[...new Set(entries.flatMap(c=>[c.title,...(c.aliases||[])]))].filter(t=>t!==first.title);
    first.evidence=[...new Map(entries.flatMap(c=>c.evidence.map(e=>[e.id,e]))).values()];
    for (const id of ids) mapping.set(id,first.id);
  }
  review.concepts=review.concepts.filter(c=>!mapping.has(c.id)||mapping.get(c.id)===c.id);
  const edges=new Map();
  for (const e of review.edges) {
    e.source=mapping.get(e.source)||e.source;
    e.target=mapping.get(e.target)||e.target;
    const key=JSON.stringify([e.source,e.target,e.predicate,e.label]);
    e.claims=[...new Set([...(edges.get(key)?.claims||[]),...e.claims])];
    edges.set(key,e);
  }
  review.edges=[...edges.values()];
  if (review.ontology) {
    review.types=review.ontology.types;
    finishOntology(review,{types:review.types.map(t=>t.id),parents:review.types.map(t=>({child:t.id,parent:t.parent}))});
  }
}

export const termLabels = row => [...new Set((Array.isArray(row?.terms)?row.terms:[])
  .filter(t=>typeof t==="string"&&t.trim().length>1&&t.trim().length<=140).map(t=>t.trim()))];

export function termIndex(claims) {
  const index=new Map();
  for (const claim of claims) {
    for (const term of new Set([...(claim.terms||[]),claim.triple?.subject,claim.triple?.object].filter(Boolean))) {
      if (!index.has(term)) index.set(term,[]);
      index.get(term).push(claim.id);
    }
  }
  return index;
}

export function synthesisGroups(claims) {
  if (claims.length<=10) return [claims];
  const ordered=new Map();
  const index=new Map(), paper=new Map(claims.map(c=>[c.id,c.paper]));
  for (const [label,ids] of termIndex(claims)) {
    const key=label.normalize("NFKC").toLowerCase();
    if (!index.has(key)) index.set(key,new Set());
    for (const id of ids) index.get(key).add(id);
  }
  for (const ids of [...index.values()].sort((a,b)=>a.size-b.size)) {
    if (ids.size<2) continue;
    const groups=new Map();
    for (const id of ids) {
      const pid=paper.get(id);
      if (!groups.has(pid)) groups.set(pid,[]);
      groups.get(pid).push(id);
    }
    const count=Math.max(...[...groups.values()].map(g=>g.length));
    for (let i=0;i<count;i++) {
      for (const group of groups.values()) if (group[i]) ordered.set(group[i],null);
    }
  }
  for (const claim of claims) ordered.set(claim.id,claim);
  const values=[...ordered.values()], groups=[];
  const limit=values.length>60?24:10;
  let batch=[], size=0;
  for (const claim of values) {
    const cost=JSON.stringify({...conciseClaim(claim),terms:claim.terms}).length;
    if (batch.length && (batch.length===limit || size+cost>24000)) {
      groups.push(batch);
      batch=[];
      size=0;
    }
    batch.push(claim);
    size+=cost;
  }
  groups.push(batch);
  return groups;
}

export const conciseClaim=({id,paper,kind,type,quote,claim,limits,triple})=>({id,paper,kind,type,quote,claim,limits,triple});

export function auditPayload(review) {
  const evidence=new Map();
  const concepts=review.concepts.map(({evidence:refs,...concept})=>{
    for (const claim of refs) evidence.set(claim.id,conciseClaim(claim));
    return {...concept,claims:refs.map(e=>e.id)};
  });
  return {concepts,claims:Object.fromEntries(evidence),edges:review.edges,types:review.types||[],intro:review.intro};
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
      terms:termLabels(row),limits:string(row.limits,360),sourceText:block.text,...(triple?{triple}:{})});
  }
  return claims;
}

export function reviewFrom(raw,claims,project,allowEmpty=false) {
  const evidence=new Map(claims.map(c=>[c.id,c])), known=new Map(), edges=[], pairs=new Set();
  const types=proposedTypes(raw.types);
  const references = values => Array.isArray(values)?[...new Set(values.filter(id=>typeof id==="string"&&evidence.has(id)))]:[];
  for (const row of items(raw,"concepts")) {
    const id=string(row.id,64), title=string(row.title,140), definition=string(row.definition,1800);
    const claims=references(row.claims);
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(id)||known.has(id)||!title||!definition||!claims.length) continue;
    const aliases=(Array.isArray(row.aliases)?row.aliases:[]).slice(0,10).map(a=>string(a,100)).filter(Boolean);
    const classId=slug(row.classId);
    known.set(id,{id,title,definition,detail:string(row.detail,1400),nuance:string(row.nuance,1100),aliases,evidence:claims.map(k=>evidence.get(k)),...(types.has(classId)?{classId}:{})});
  }
  for (const row of items(raw,"edges")) {
    const a=known.get(row.source), b=known.get(row.target), label=string(row.label,120), predicate=slug(row.predicate);
    let refs=references(row.claims);
    const key=JSON.stringify([row.source,row.target,predicate]);
    if (!a||!b||a===b||!label||pairs.has(key)||!a.evidence.some(c=>refs.includes(c.id))||!b.evidence.some(c=>refs.includes(c.id))) continue;
    if (predicate) refs=refs.filter(id=>evidence.get(id).triple&&a.evidence.some(c=>c.id===id)&&b.evidence.some(c=>c.id===id));
    if (!refs.length) continue;
    pairs.add(key);
    edges.push({source:a.id,target:b.id,label,claims:refs,...(predicate?{predicate}:{})});
  }
  if (!known.size&&!allowEmpty) throw new Problem("No evidence-linked concepts were returned",502);
  return {title:string(raw.title,180)||localized(project,"title"), intro:string(raw.intro,2400),
    concepts:[...known.values()],edges,types:[...types.values()]};
}

export function auditReview(review, raw, allowEmpty=false) {
  const accepted=new Set(Array.isArray(raw.concepts)?raw.concepts.filter(x=>typeof x==="string"):[]);
  const definitions=new Set(Array.isArray(raw.definitionsOnly)?raw.definitionsOnly:[]);
  for (const id of definitions) accepted.add(id);
  const edgeKey=e=>JSON.stringify([e.source,e.target,slug(e.predicate)]);
  const edges=new Set(items(raw,"edges").map(edgeKey));
  const pairKey=e=>JSON.stringify([e.source,e.target]);
  const pairCounts=new Map();
  for (const edge of review.edges) pairCounts.set(pairKey(edge),(pairCounts.get(pairKey(edge))||0)+1);
  const concepts=review.concepts.filter(c=>accepted.has(c.id))
    .map(c=>definitions.has(c.id)?{...c,detail:"",nuance:""}:c);
  if (!concepts.length&&!allowEmpty) throw new Problem("The audit could not confirm any synthesized concept",502);
  return finishOntology({...review,concepts,intro:string(raw.intro,2400),
    edges:review.edges.filter(e=>accepted.has(e.source)&&accepted.has(e.target)&&
      (edges.has(edgeKey(e))||pairCounts.get(pairKey(e))===1&&edges.has(edgeKey({...e,predicate:""}))))},raw);
}

export function mergeReviews(parts,config) {
  const reviews=parts.filter(r=>r.concepts.length);
  if (!reviews.length) throw new Problem("The audit could not confirm any synthesized concept",502);
  if (reviews.length===1) return reviews[0];
  const types=new Map(), concepts=new Map(), edges=new Map();
  const unique=(map,id,fields)=>{
    let key=id, suffix=2;
    while (map.has(key)&&Object.entries(fields).some(([name,value])=>map.get(key)[name]!==value)) {
      key=id.slice(0,50)+"-"+suffix++;
    }
    return key;
  };
  for (const review of reviews) {
    const kind=new Map(), term=new Map(), local=review.ontology?.types||[];
    for (const {id,label} of local) {
      const key=unique(types,id,{label});
      kind.set(id,key);
      if (!types.has(key)) types.set(key,{id:key,label});
    }
    for (const row of local) {
      const type=types.get(kind.get(row.id)), parent=kind.get(row.parent)||null;
      type.parent="parent" in type && type.parent!==parent ? null : parent;
    }
    for (const c of review.concepts) {
      const classId=kind.get(c.classId);
      const id=unique(concepts,c.id,{title:c.title,classId,definition:c.definition});
      term.set(c.id,id);
      const prior=concepts.get(id), depth=item=>Number(Boolean(item.detail))+Number(Boolean(item.nuance));
      const best=prior && depth(prior)>=depth(c)?prior:c;
      concepts.set(id,{...best,id,classId,aliases:[...new Set([...(prior?.aliases||[]),...(c.aliases||[])])],evidence:[...(prior?.evidence||[]),...c.evidence]});
    }
    for (const edge of review.edges) {
      const source=term.get(edge.source),target=term.get(edge.target);
      const key=JSON.stringify([source,target,edge.predicate,edge.label]);
      edges.set(key,{...edge,source,target,claims:[...(edges.get(key)?.claims||[]),...edge.claims]});
    }
  }
  return finishOntology({title:localized(config,"title"),intro:[...new Set(reviews.map(r=>r.intro).filter(Boolean))].join("\n\n"),
    types:[...types.values()],concepts:[...concepts.values()],edges:[...edges.values()]},
  {types:[...types.keys()],parents:[...types.values()].map(({id,parent})=>({child:id,parent}))});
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
  if (review?.coverage?.fullTexts) for (const [key,paper] of valid) if (paper.status!=="include") valid.delete(key);
  if (review?.stale) result.push("> "+(ru?"Корпус изменился после сборки.":"The corpus changed since this review was built."),"");
  if (review?.intro) result.push(review.intro,"");
  if (review?.coverage?.fullTexts && !review.stale) {
    const n=review.inspected.length, total=n+review.omitted.length;
    result.push(ru?"Полные тексты: "+n+" из "+total+".":"Full texts: "+n+" of "+total+".","");
    for (const id of review.omitted) if (valid.has(id)) result.push((ru?"- Нет полного текста: ":"- Missing full text: ")+label(valid.get(id).title));
    result.push("");
  }
  for (const term of review?.concepts||[]) {
    const entries=term.evidence.filter(e=>valid.has(e.paper));
    if (!entries.length) continue;
    result.push("## "+label(term.title),"",term.definition,"");
    if (term.aliases?.length) result.push((ru?"Другие названия: ":"Also known as: ")+term.aliases.map(label).join(", "),"");
    if (term.detail) result.push(ru?"### Как это работает":"### How it works","",term.detail,"");
    if (term.nuance) result.push(ru?"### Нюансы и границы применимости":"### Distinctions and limits","",term.nuance,"");
    result.push(ru?"**Источники**":"**Sources**","");
    for (const e of entries) {
      result.push(`- [${label(valid.get(e.paper).title)}](<${e.url}>) · ${e.block} — ${e.claim}`);
      if (e.quote) result.push("  > "+e.quote);
    }
    result.push("");
  }
  if (!review?.stale && Object.keys(review?.termIndex||{}).length) {
    result.push(ru?"## Термины в проверенных свидетельствах":"## Terms in verified claims","");
    const index=new Map([...review.concepts.flatMap(c=>c.evidence),...review.supporting].filter(e=>valid.has(e.paper)).map(e=>[e.id,e]));
    for (const [term,ids] of Object.entries(review.termIndex).sort()) {
      const links=ids.map(id=>index.get(id)).filter(Boolean).map(e=>"["+label(valid.get(e.paper).title)+"](<"+e.url+">) · "+e.block);
      if (links.length) result.push("- **"+label(term)+"** — "+[...new Set(links)].join(", "));
    }
    result.push("");
  }
  if (!review?.stale && review?.supporting?.length) {
    result.push(ru?"## Проверенные свидетельства вне определений":"## Verified evidence outside definitions","");
    for (const e of review.supporting.filter(e=>valid.has(e.paper))) {
      result.push("- ["+label(valid.get(e.paper).title)+"](<"+e.url+">) · "+e.block+" — "+e.claim,"  > "+e.quote);
      if (e.limits) result.push("  - "+e.limits);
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
