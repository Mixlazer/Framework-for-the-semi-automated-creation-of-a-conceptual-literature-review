const stopWords = new Set((
  "about after against all also always among and are based because been before being between both but can can't cannot could didn't does doesn't during each for from going had has have how into isn't its may more most new not one only other our out over same should than that the their them then these they this those through thus two under understanding upon use used using very was were what when where which while who will with within wouldn't would study studies paper papers article articles result results provide shows presented approach proposed method methods compared comparing examined evaluated evaluate tested testing " +
  "без более был была были было быть вам вас весь все всего всей где для если еще или как какие когда кого которой которую который кто лишь между мой нам нас наш него нее нет ним них она они оно под при про сам себя свои так также такой там тех того тоже том тот уже чем что чтобы эта эти это этом статьи статья работа работы результаты исследование исследования предложен предложена рассматривается сравнивается оценили"
).split(" "));
const words = /[\p{L}\p{N}]+(?:[-‑–'’][\p{L}\p{N}]+)*/gu;
const definition = /^\s*(?:(?:is|are|means|refers to|denotes|это|означает|называется|представляет собой)(?=\s|$)|[—–]\s)/iu;
const keyOf = word => word.normalize("NFKC").toLowerCase().replaceAll("ё","е").replace(/[‑–]/g,"-").replaceAll("’","'");
const singular = word => /^[a-z]{5,}s$/.test(word) && !/(?:ss|us|is|ics|ies)$/.test(word) ? word.slice(0,-1) : word;
const ranked = (a,b) => b.score - a.score || a.id.localeCompare(b.id);

function phrases(paper, language) {
  const found = new Map();
  const abstract = paper.abstract || paper.summaries?.[language] || paper.summaries?.en || "";
  // shortcut: extract from metadata during triage; verified full-text terms come from the review build.
  const parts = [[paper.title,"title"], ...abstract.slice(0,3200).split(/(?<=[.!?;])\s+|\n+/u).map(text => [text,"abstract"])];
  for (const [part,kind] of parts) {
    const text = part.trim().replace(/\s+/gu," ");
    let run = [];
    for (const match of text.matchAll(words)) {
      const word = match[0], key = keyOf(word), previous = run.at(-1);
      if (previous && !/^\s+$/u.test(text.slice(previous.index + previous[0].length,match.index))) run = [];
      if (!/\p{L}/u.test(word) || stopWords.has(key) || (word.length < 3 && !/^[A-Z]{2}$/.test(word))) {
        run = [];
        continue;
      }
      run = [...run.slice(-2),match];
      for (let size=1; size<=run.length; size++) {
        const group = run.slice(-size), keys = group.map(item => keyOf(item[0]));
        keys[size-1] = singular(keys[size-1]);
        const id = keys.join(" ");
        const title = group.map(item=>item[0]).join(" ");
        const priority = kind === "title" ? 0 : definition.test(text.slice(match.index+word.length)) ? 2 : 1;
        const score = (kind === "title" ? 3 : 1) * (size === 2 ? 2 : size === 3 ? 1.5 : 1);
        const existing = found.get(id);
        if (existing) existing.score += score;
        if (existing && existing.priority >= priority) continue;
        const start = Math.max(0,group[0].index - 80), end = Math.min(text.length,match.index+word.length+180);
        const quote = (start ? "…" : "") + text.slice(start,end).trim() + (end < text.length ? "…" : "");
        found.set(id,{id,title,source:{paper:paper.id,quote,kind,priority},priority,score:existing?.score ?? score});
      }
    }
  }
  return [...found.values()].sort(ranked).slice(0,24);
}

export function selectionTermGraph(papers, language) {
  const terms = new Map(), paperTerms = [];
  for (const paper of papers) {
    if (paper.status !== "include") continue;
    const candidates = phrases(paper,language);
    paperTerms.push(candidates);
    for (const {id,title,source,score,priority} of candidates) {
      if (!terms.has(id)) terms.set(id,{id,title,sources:[],score:0,priority});
      const term = terms.get(id);
      term.sources.push(source);
      term.score += Math.min(score,14) + 3;
      if (priority > term.priority) Object.assign(term,{title,priority});
    }
  }
  const redundant = new Set();
  for (const phrase of terms.values()) {
    const parts = phrase.id.split(" ");
    if (parts.length === 1) continue;
    for (const id of parts.map(singular)) {
      const single = terms.get(id);
      if (single && phrase.score >= single.score && phrase.sources.length === single.sources.length &&
          phrase.sources.every((source,i) => source.paper === single.sources[i].paper)) redundant.add(id);
    }
  }
  const nodes = [...terms.values()].filter(term => !redundant.has(term.id)).sort(ranked).slice(0,24);
  const visible = new Set(nodes.map(term => term.id)), links = new Map();
  for (const candidates of paperTerms) {
    const ids = candidates.filter(term => visible.has(term.id)).slice(0,6).map(term => term.id).sort();
    for (let i=0; i<ids.length; i++) {
      for (const target of ids.slice(i+1)) {
        const source = ids[i];
        if (` ${target} `.includes(` ${source} `) || ` ${source} `.includes(` ${target} `)) continue;
        const key = `${source}\0${target}`;
        const edge = links.get(key) || {source,target,kind:"related",count:0};
        edge.count++;
        links.set(key,edge);
      }
    }
  }
  return {nodes,edges:[...links.values()]};
}

// A title or alias must identify exactly one reviewed concept before a term
// can share its node. Keep mention evidence independent of reviewed claims.
export function conceptMap(concepts, relations, terms, layer="all") {
  const aliases = new Map(), ids = new Map();
  const nodes = new Map(concepts.map(concept=>[concept.id,{...concept,sources:[]}]));
  const normalize = value=>keyOf(value).trim().replace(/\s+/gu," ");
  for (const concept of concepts) {
    for (const label of [concept.title,...(concept.aliases||[])]) {
      const key = normalize(label);
      aliases.set(key,aliases.has(key) && aliases.get(key)!==concept.id ? null : concept.id);
    }
  }
  for (const term of terms.nodes) {
    const id = aliases.get(normalize(term.title)) || "mention:"+term.id;
    ids.set(term.id,id);
    if (!nodes.has(id)) nodes.set(id,{...term,id,sources:[]});
    const node = nodes.get(id);
    node.termId ??= term.id;
    node.termTitle ??= term.title;
    for (const source of term.sources) {
      if (!node.sources.some(s=>s.paper===source.paper)) node.sources.push(source);
    }
  }
  const visible = [...nodes.values()].filter(n=>layer==="review" ? n.definition : layer==="mentions" ? n.sources.length : true)
    .map(n=>layer==="mentions" ? {id:n.id,title:n.termTitle,sources:n.sources,termId:n.termId} : n);
  const links = new Map();
  if (layer!=="mentions") for (const edge of relations) {
    const key = JSON.stringify([edge.source,edge.target]), previous = links.get(key);
    links.set(key,previous ? {...previous,label:previous.label+" · "+edge.label} : edge);
  }
  if (layer!=="review") for (const edge of terms.edges) {
    const source=ids.get(edge.source), target=ids.get(edge.target);
    if (source===target) continue;
    const key = "mention:"+JSON.stringify([source,target].sort());
    const sources = nodes.get(source).sources, targets = nodes.get(target).sources;
    const papers = sources.filter(s=>targets.some(t=>t.paper===s.paper)).map(s=>s.paper);
    links.set(key,{source,target,kind:"related",count:papers.length,papers});
  }
  return {nodes:visible,edges:[...links.values()],ids};
}

// Shared phrases describe topical similarity only, never a citation.
export function publicationLinks(nodes, links, language) {
  const ids = new Set(nodes.map(p => p.id));
  const edges = links.filter(e => ids.has(e.source) && ids.has(e.target));
  const pair = (a,b) => JSON.stringify([a,b].sort());
  const connected = new Set(edges.map(e => pair(e.source,e.target)));
  const groups = new Map();
  for (const paper of nodes) {
    for (const term of phrases(paper,language)) {
      if (!term.id.includes(" ")) continue;
      if (!groups.has(term.id)) groups.set(term.id,[]);
      groups.get(term.id).push(paper.id);
    }
  }
  const degree = new Map();
  for (const [phrase, group] of [...groups].sort((a,b)=>a[1].length-b[1].length)) {
    if (group.length > Math.max(3,nodes.length/2)) continue;
    for (const [i,source] of group.entries()) for (const target of group.slice(i+1)) {
      const key = pair(source,target);
      if (connected.has(key) || [source,target].some(id=>degree.get(id)>=3)) continue;
      connected.add(key);
      for (const id of [source,target]) degree.set(id,(degree.get(id)||0)+1);
      edges.push({source,target,kind:"related",origin:phrase});
    }
  }
  return edges;
}

// A bibliography may spell out a final acronym. Require a long unique title stem, author and year.
function expandedTitle(text,paper,selected) {
  const match=paper.title.match(/\s([A-Z]{2,6})s?$/);
  if (!match || !paper.year || !paper.authors?.length) return false;
  const stem=norm(paper.title.slice(0,match.index));
  if (stem.length<32 || selected.some(p=>p!==paper && norm(p.title).startsWith(stem+" "))) return false;
  const surname=norm(paper.authors[0].split(",")[0]).split(" ").at(-1);
  const start=text.indexOf(" "+stem+" ");
  if (start<0 || !surname || !text.slice(Math.max(0,start-180),start+1).includes(" "+surname+" ")) return false;
  const tail=text.slice(start+stem.length+2,start+stem.length+152);
  const acronym=match[1].toLowerCase();
  const initials=tail.split(" ").slice(0,acronym.length).map(w=>w[0]).join("");
  return (initials===acronym || (acronym[0]===acronym[1] && initials.startsWith(acronym.slice(1)))) &&
    tail.includes(" "+paper.year+" ");
}
const norm=s=>typeof s==="string"?s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim():"";
export function citationGraph(papers,links,metadata={}) {
  const selected=papers.filter(p=>p.status==="include");
  const byId=new Map(selected.map(p=>[p.id,p]));
  const targets=new Map(), incoming=new Map(selected.map(p=>[p.id,new Set()]));
  const arxiv=s=>String(s||"").toLowerCase().replace(/v\d+$/,"");
  const keys=(sid,ax,doi,title)=>[sid&&"s:"+sid,ax&&"a:"+arxiv(ax),doi&&"d:"+String(doi).toLowerCase(),
    norm(title).length>=24&&"t:"+norm(title)].filter(Boolean);
  for (const p of selected) {
    const entry=metadata[p.id]?.record;
    for (const key of keys(entry?.paperId||p.s2,p.arxiv,p.doi,p.title)) {
      if (!targets.has(key)) targets.set(key,p.id);
      else if (targets.get(key)!==p.id) targets.set(key,null);
    }
  }
  const citations=[], related=[];
  function add(source,target,origin) {
    const refs=incoming.get(target);
    if (!refs || !byId.has(source) || source===target || refs.has(source)) return;
    refs.add(source);
    citations.push({source,target,kind:"cites",origin});
  }
  for (const edge of links) {
    if (edge.kind==="cites") add(edge.source,edge.target,edge.origin);
    else if (byId.has(edge.source)&&byId.has(edge.target)) related.push(edge);
  }
  const records=new Map();
  for (const p of selected) {
    const {record,bibliography}=metadata[p.id]||{};
    if (Array.isArray(record?.references)) for (const ref of record.references) {
      if (!ref) continue;
      const ids=ref.externalIds;
      const id=keys(ref.paperId,ids?.ArXiv,ids?.DOI,ref.title).map(k=>targets.get(k)).find(Boolean);
      if (id) add(p.id,id,"Semantic Scholar");
    }
    if (bibliography) {
      const text=" "+norm(bibliography)+" ";
      for (const found of bibliography.matchAll(/\b(?:arxiv\s*:\s*|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5})(?:v\d+)?\b/gi)) {
        add(p.id,targets.get("a:"+found[1]),"PDF / HTML");
      }
      for (const found of bibliography.matchAll(/\b10\.\d{4,9}\/[^\s<>"]+/gi)) {
        add(p.id,targets.get("d:"+found[0].toLowerCase().replace(/[.,;:]+$/,"")),"PDF / HTML");
      }
      for (const other of selected) {
        const name=norm(other.title);
        if (targets.get("t:"+name)===other.id &&
            (text.includes(" "+name+" ") || expandedTitle(text,other,selected))) add(p.id,other.id,"PDF / HTML");
      }
    }
    const count=record?.citationCount;
    const authors=Array.isArray(record?.authors)?record.authors.map(a=>a?.name).filter(a=>typeof a==="string"&&a):[];
    records.set(p.id,{count:Number.isSafeInteger(count)&&count>=0?count:null,authors});
  }
  // Do not mix catalog totals with counts from a smaller corpus on the same scale.
  const global=selected.length>0&&selected.every(p=>records.get(p.id).count!==null);
  const nodes=selected.map(p=>{
    const {count,authors}=records.get(p.id), internal=incoming.get(p.id).size;
    const year=metadata[p.id]?.record?.year;
    return {...p,year:p.year || (Number.isInteger(year)?year:null),authors:p.authors?.length?p.authors:authors,citationCount:count,internal,
      sizeCount:global?count:internal};
  });
  const maximum=Math.max(1,...nodes.map(n=>n.sizeCount));
  for (const node of nodes) node.sizeMax=maximum;
  return {nodes,global,edges:[...citations,...related]};
}
