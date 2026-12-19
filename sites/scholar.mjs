import {parseDocument, DomUtils} from "htmlparser2";
import {Problem,blocksFrom,digest,string,urlOf} from "./data.mjs";

const ATOM = "https://export.arxiv.org/api/query";
const CROSSREF = "https://api.crossref.org/works";
const OPENALEX = "https://api.openalex.org/works";
const ARXIV = /^(?:[a-z.\-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i;
const DOI = /^10\.\d{4,9}\/[^\s]+$/i;
const clean = value => String(value ?? "").replace(/\s+/gu," ").trim();
const text = node => clean(node ? DomUtils.textContent(node) : "");
const tags = (node,name) => DomUtils.findAll(item => item.name === name,node.children || []);
const direct = (node,name) => node.children?.find(item => item.name === name);
const absolute = (base,params) => base + "?" + new URLSearchParams(params);
const baseArxiv = value => value.replace(/v\d+$/i,"");
function arxivId(href) {
  const match = /^(?:https?:\/\/(?:www\.)?arxiv\.org\/)?(?:abs\/|pdf\/|html\/)?([^?#]+?)(?:\.pdf)?$/i.exec(href);
  return match && ARXIV.test(match[1]) ? match[1] : null;
}

export async function fetchText(url,options={},limit=1_000_000,timeout=19_000) {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),timeout);
  let reader;
  try {
    const response = await fetch(url,{...options,redirect:"manual",signal:controller.signal});
    if (!response.ok) {
      const error=new Problem("The upstream service returned HTTP " + response.status,502);
      error.upstreamStatus=response.status;
      throw error;
    }
    if (!response.body) throw new Problem("The upstream service returned an empty body",502);
    reader = response.body.getReader();
    const chunks = [], decoder = new TextDecoder();
    let length = 0;
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      length+=value.byteLength;
      if (length>limit) {
        await reader.cancel();
        throw new Problem("The upstream response exceeded its size limit",502);
      }
      chunks.push(decoder.decode(value,{stream:true}));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    if (error instanceof Problem) throw error;
    if (controller.signal.aborted) throw new Problem("The upstream service timed out",502);
    throw new Problem("The upstream service was unavailable",502);
  } finally {
    clearTimeout(timer);
    reader?.releaseLock();
  }
}
export async function fetchJson(url,options) {
  try { return JSON.parse(await fetchText(url,options)); }
  catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem("The upstream service returned invalid JSON",502);
  }
}

export function parseAtom(raw) {
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) throw new Problem("Unexpected bibliography XML",502);
  const document = parseDocument(raw,{xmlMode:true});
  return tags(document,"entry").flatMap(entry => {
    const id = arxivId(text(direct(entry,"id"))), title = text(direct(entry,"title"));
    if (!id || !title) return [];
    return [{id:"arxiv:"+baseArxiv(id),arxiv:id,title,abstract:text(direct(entry,"summary")).slice(0,5000),
      year:Number(text(direct(entry,"published")).slice(0,4)) || null,
      authors:tags(entry,"author").map(a => text(direct(a,"name"))).filter(Boolean).slice(0,40),
      url:"https://arxiv.org/abs/"+id,origin:"arXiv"}];
  });
}
async function atom(params) {
  return parseAtom(await fetchText(absolute(ATOM,{max_results:"14",...params}),{headers:{Accept:"application/atom+xml"}}));
}

function cross(item) {
  const doi = String(item.DOI || "").toLowerCase(), title = clean(item.title?.[0]);
  if (!DOI.test(doi) || !title) return null;
  const ax = arxivId(doi.replace(/^10\.48550\/arxiv\./i,""));
  return {id:ax?"arxiv:"+baseArxiv(ax):"doi:"+doi,arxiv:ax,doi,title,
    abstract:text(parseDocument(item.abstract || "")).slice(0,5000),
    authors:(item.author || []).slice(0,40).map(a => clean([a.given,a.family].filter(Boolean).join(" "))).filter(Boolean),
    year:item.published?.["date-parts"]?.[0]?.[0] || null,
    url:ax?"https://arxiv.org/abs/"+ax:"https://doi.org/"+doi,origin:"Crossref"};
}
function openalex(item) {
  const key = item.id?.split("/").at(-1), doi = item.doi?.replace(/^https:\/\/doi\.org\//i,"");
  const title = clean(item.display_name);
  if (!key || !title) return null;
  const inverted = item.abstract_inverted_index || {};
  const derived = Object.entries(inverted).flatMap(([word, positions])=>positions.map(index=>[index,word]));
  const ax = doi && arxivId(doi.replace(/^10\.48550\/arxiv\./i,""));
  return {id:ax?"arxiv:"+baseArxiv(ax):doi?"doi:"+doi:"oa:"+key,arxiv:ax,doi,openalex:key,title,
    abstract:derived.sort((a,b)=>a[0]-b[0]).map(([,word])=>word).join(" ").slice(0,5000),
    authors:(item.authorships || []).slice(0,40).map(a=>a.author?.display_name).filter(Boolean),
    year:item.publication_year || null,url:ax?"https://arxiv.org/abs/"+ax:doi?"https://doi.org/"+doi:"https://openalex.org/"+key,
    origin:"OpenAlex"};
}

export async function knownPaper(body) {
  const value = string(body.identifier,280), title = string(body.title,350), abstract = string(body.abstract,11000);
  const paperArxiv = arxivId(value);
  const doi = value.replace(/^https?:\/\/doi\.org\//i,"").toLowerCase();
  if (paperArxiv) {
    try {
      const paper = (await atom({id_list:paperArxiv,max_results:"1"}))[0];
      if (paper) return paper;
    } catch { /* a manual citation with title can still be saved */ }
    if (title) return {id:"arxiv:"+baseArxiv(paperArxiv),arxiv:paperArxiv,url:"https://arxiv.org/abs/"+paperArxiv,title,abstract,origin:"Manual"};
  }
  if (DOI.test(doi)) {
    try {
      const p = cross((await fetchJson(CROSSREF + "/" + encodeURIComponent(doi))).message);
      if (p) return p;
    } catch { /* metadata is optional when the editor enters it */ }
    if (title) return {id:"doi:"+doi,doi,url:"https://doi.org/"+doi,title,abstract,origin:"Manual"};
  }
  if (title && value.startsWith("https://")) {
    const url = urlOf(value).href;
    return {id:"manual:"+(await digest(url)).slice(0,20),url,title,abstract,origin:"Manual"};
  }
  throw new Problem("Enter an arXiv ID or DOI. For a manual citation, also enter a title.",400,"invalid_paper_identifier");
}

export async function lookup(queries, env) {
  const tasks = [];
  for (const q of queries.slice(0,3)) {
    const words = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])].slice(0,6);
    if (words.length) tasks.push(["arXiv",()=>atom({search_query:words.map(w=>'all:"'+w+'"').join(" AND "),sortBy:"relevance"})]);
    tasks.push(["Crossref",async ()=> (await fetchJson(absolute(CROSSREF,{"query.bibliographic":q,rows:"14"})))
      .message.items.map(cross).filter(Boolean)]);
    if (env.REVIEW_OPENALEX_API_KEY) tasks.push(["OpenAlex",async ()=> (await fetchJson(absolute(OPENALEX,
      {api_key:env.REVIEW_OPENALEX_API_KEY,search:q,per_page:"12"}))).results.map(openalex).filter(Boolean)]);
  }
  const collected = await Promise.all(tasks.map(async ([name,task])=>{
    try { return {items:await task()}; }
    catch { return {items:[],warning:name}; }
  }));
  const records = new Map(collected.flatMap(r=>r.items).map(p=>[p.id,p]));
  return {papers:[...records.values()],warnings:[...new Set(collected.map(r=>r.warning).filter(Boolean))]};
}

const hasClass = (node,name) => (" " + (node.attribs?.class || "").replace(/\s+/g," ") + " ").includes(" "+name+" ");
async function html(paper) {
  const supplied = paper.arxiv;
  if (!supplied || !ARXIV.test(supplied)) throw new Problem("This work has no arXiv HTML identifier");
  const id = /v\d+$/i.test(supplied) ? supplied : (await atom({id_list:supplied,max_results:"1"}))[0]?.arxiv;
  if (!id || !/v\d+$/i.test(id)) throw new Problem("Could not pin an arXiv version",502);
  const url = "https://arxiv.org/html/" + id;
  return {url, tree:parseDocument(await fetchText(url,{},3_000_000))};
}

export async function importHtml(paper) {
  const {url,tree} = await html(paper);
  const main = DomUtils.findAll(n=>n.name==="article" || hasClass(n,"ltx_document"),tree.children)[0];
  if (!main) throw new Problem("This arXiv work has no readable HTML version",502);
  // Read the article in document order, including tables, captions, equations and appendices.
  const blocks = [];
  let pending=[];
  function flush(anchor) {
    for (const block of blocksFrom(clean(pending.join("")))) {
      blocks.push({id:"html-"+(blocks.length+1),text:block.text,
        url:anchor?url+"#"+encodeURIComponent(anchor):url});
    }
    pending=[];
  }
  function visit(node,anchor) {
    if (node.type==="text") { pending.push(node.data); return; }
    if (!node.name || ["script","style","nav","annotation","annotation-xml"].includes(node.name) ||
      hasClass(node,"ltx_bibliography")) return;
    if (node.name==="br") { pending.push(" "); return; }
    const boundary=["section","div","article","p","li","tr","figcaption","pre","blockquote","h1","h2","h3","h4"].includes(node.name);
    if (boundary) flush(anchor);
    const target=boundary && node.attribs?.id || anchor;
    if (node.name==="math" && node.attribs?.alttext) pending.push(node.attribs.alttext);
    else for (const child of node.children||[]) visit(child,target);
    if (node.name==="td"||node.name==="th") pending.push(" ");
    if (boundary) flush(target);
  }
  visit(main,"");
  flush("");
  if (new TextEncoder().encode(JSON.stringify(blocks)).length>1800000) throw new Problem("Article exceeds hosted storage limit",413);
  if (!blocks.length) throw new Problem("Could not extract passages from the arXiv HTML source",502);
  const bibliography=DomUtils.findAll(n=>hasClass(n,"ltx_bibliography"),tree.children)[0];
  return {kind:"fulltext",url,blocks,...(bibliography?{bibliography:text(bibliography)}:{})};
}

export async function neighbors(papers, env) {
  const results = await Promise.all(papers.slice(0,3).map(async paper=>{
    const candidates = [], edges = [], issues = [];
    if (paper.arxiv) {
      try {
        const {tree} = await html(paper);
        const section = DomUtils.findAll(n=>hasClass(n,"ltx_bibliography"),tree.children)[0];
        const ids = [...new Set((section?tags(section,"a"):[]).map(a=>arxivId(a.attribs?.href || "")).filter(Boolean).map(baseArxiv))]
          .filter(id=>id!==baseArxiv(paper.arxiv)).slice(0,10);
        if (ids.length) {
          const linked=await atom({id_list:ids.join(","),max_results:String(ids.length)});
          candidates.push(...linked);
          edges.push(...linked.map(p=>({source:paper.id,target:p.id,kind:"cites",origin:"arXiv bibliography"})));
        }
      } catch { issues.push("arXiv bibliography"); }
    }
    if (env.REVIEW_OPENALEX_API_KEY && (paper.doi || paper.openalex)) {
      try {
        const key=paper.openalex || "https://doi.org/"+paper.doi;
        const auth={api_key:env.REVIEW_OPENALEX_API_KEY};
        const work=await fetchJson(absolute(OPENALEX+"/"+encodeURIComponent(key),auth));
        const citing=(await fetchJson(absolute(OPENALEX,{...auth,filter:"cites:"+work.id.split("/").at(-1),per_page:"10"})))
          .results.map(openalex).filter(Boolean);
        candidates.push(...citing);
        edges.push(...citing.map(p=>({source:p.id,target:paper.id,kind:"cites",origin:"OpenAlex"})));
      } catch { issues.push("OpenAlex citation graph"); }
    }
    if (paper.doi) {
      try {
        const item=(await fetchJson(CROSSREF+"/"+encodeURIComponent(paper.doi))).message;
        const ids=[...new Set((item.reference || []).map(r=>r.DOI).filter(d=>d && DOI.test(d)))].slice(0,5);
        const found=await Promise.allSettled(ids.map(async id=>cross((await fetchJson(CROSSREF+"/"+encodeURIComponent(id))).message)));
        const linked=found.flatMap(row=>row.status==="fulfilled"&&row.value?[row.value]:[]);
        candidates.push(...linked);
        edges.push(...linked.map(p=>({source:paper.id,target:p.id,kind:"cites",origin:"Crossref"})));
      } catch { issues.push("Crossref bibliography"); }
    }
    return {candidates,edges,issues};
  }));
  return {papers:results.flatMap(r=>r.candidates),links:results.flatMap(r=>r.edges),warnings:results.flatMap(r=>r.issues)};
}

export async function publicationData(env,papers,sourceOf) {
  const result=Object.create(null), ids=[];
  for (const paper of papers) {
    const source=await sourceOf(paper);
    result[paper.id]={};
    if (source.kind==="fulltext") {
      const refs=source.bibliography || source.blocks.map(b=>b.text).join(" ")
        .split(/(?:\b(?:R\s*EFERENCES|References|Bibliography|BIBLIOGRAPHY)\b|Список литературы|Литература)(?!\s+(?:to|in|for|are|and)\b)/u)[1];
      if (refs) result[paper.id].bibliography=refs.split(/\b(?:Appendix A|APPENDIX A|Appendices|APPENDICES)\b|Приложение А/u)[0];
    }
    const key=paper.s2 || (paper.arxiv?"ARXIV:"+baseArxiv(paper.arxiv):paper.doi?"DOI:"+paper.doi:null);
    if (key) ids.push([paper.id,key]);
  }
  for (let i=0;i<ids.length;i+=50) {
    const batch=ids.slice(i,i+50);
    try {
      const headers={"Content-Type":"application/json"};
      if (env.REVIEW_S2_API_KEY) headers["x-api-key"]=env.REVIEW_S2_API_KEY;
      const response=await fetchText("https://api.semanticscholar.org/graph/v1/paper/batch?fields=authors,year,citationCount,references.externalIds,references.title",
        {method:"POST",headers,body:JSON.stringify({ids:batch.map(([,key])=>key)})},8_000_000,10000);
      const rows=JSON.parse(response);
      if (Array.isArray(rows)&&rows.length===batch.length) rows.forEach((row,j)=>{
        if (row) result[batch[j][0]].record=row;
      });
    } catch { break; }
  }
  return result;
}
