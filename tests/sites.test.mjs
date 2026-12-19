import {test} from "node:test";
import assert from "node:assert/strict";
import {Miniflare} from "miniflare";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {auditReview,claimsFrom,groundedAnswer,reconcileConcepts,synthesisGroups} from "../sites/knowledge.mjs";
import {citationGraph} from "../web/selection-terms.js";
import {parseAtom} from "../sites/scholar.mjs";

await import("../scripts/build-sites.mjs");
const root = new URL("../",import.meta.url);
const domain = "http://review.test";
const observed=[];
const quote="A local experiment measured auditable evidence";
const records={
  "2305.14325v2":{title:"Debate & Evidence",abstract:quote+" against independent sources."},
  "2402.18272v1":{title:"Independent Verification",abstract:"A verified baseline for evidence quality."},
};
const atom=(values)=> `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${values.map(id=>`
  <entry><id>https://arxiv.org/abs/${id}</id><title>${records[id].title.replaceAll("&","&amp;")}</title>
  <summary>${records[id].abstract}</summary><author><name>Test Author</name></author>
  <published>2023-05-01T10:00:00Z</published></entry>`).join("")}</feed>`;

const mf = new Miniflare({
  modules:true, compatibilityDate:"2026-07-30",
  scriptPath:fileURLToPath(new URL("dist/server/index.js",root)),
  d1Databases:{DB:"review-d1-test"},
  bindings:{REVIEW_API_ORIGIN:"https://models.fixture.test",REVIEW_FIXTURE_API_KEY:"fixture-secret"},
  outboundService:async request=>{
    const url=new URL(request.url);
    if (url.hostname==="export.arxiv.org") {
      const explicit=url.searchParams.get("id_list");
      const wanted=explicit?Object.keys(records).filter(id=>explicit.split(",").some(key=>id.startsWith(key))):["2305.14325v2"];
      return new Response(atom(wanted));
    }
    if (url.hostname==="api.crossref.org") return Response.json({message:{items:[]}});
    if (url.hostname==="arxiv.org") return new Response(`<article><section id="methods"><p>${quote} and specific limitations in this simulated experiment.</p></section>
       <section class="ltx_bibliography"><a href="https://arxiv.org/abs/2402.18272v1">Source</a></section></article>`);
    if (url.hostname==="models.fixture.test") {
      assert.equal(request.headers.get("Authorization"),"Bearer fixture-secret");
      if (url.pathname.endsWith("/models")) return Response.json({data:[{id:"find"},{id:"audit"}]});
      const {model,messages}=await request.json();
      const [prompt,payload]=messages[0].content.split("\nInput JSON:\n");
      const context=JSON.parse(payload);
      observed.push({model,prompt,context});
      const output=prompt.includes("Russian")?"Проверяемое свидетельство":"Verified evidence";
      let obj;
      if (prompt.includes("5 to 14 distinct slides")) obj={slides:Array.from({length:5},(_,i)=>output+" "+i)};
      else if (prompt.includes("bibliographic searches")) obj={queries:["debate evidence"]};
      else if (prompt.includes("Rank by relevance")) obj={papers:context.papers.map(p=>({id:p.id,summary:output,reason:output}))};
      else if (prompt.includes("Read every supplied block")) obj={claims:[
        {block:context.blocks[0].id,quote,claim:output,limits:output,
          triple:{subject:"experiment",subjectType:"study",relation:"measures",object:"evidence",objectType:"result"}},
        {block:context.blocks[0].id,quote:"This made up fragment should be rejected",claim:"fabrication"},
      ]};
      else if (prompt.includes("Compare the audited entries")) obj={groups:[]};
      else if (prompt.includes("Independently assess")) obj={verdicts:context.claims.map(c=>({id:c.id,status:"supported",reason:output}))};
      else if (prompt.includes("stable ASCII slug")) obj={title:output,intro:output,concepts:[
        {id:"verification",title:output,definition:output,detail:"Проверка.",nuance:"Ограничение.",classId:"study",claims:[context.claims[0].id]},
        {id:"measurement",title:"Measurement",definition:"Observed evidence",classId:"result",claims:[context.claims[0].id]},
        {id:"unverified",title:"Unverified",definition:"Invented",claims:["missing"]},
      ],types:[{id:"research",label:"Research"},{id:"study",label:"Study",parent:"research"},{id:"result",label:"Result"}],
      edges:[{source:"verification",target:"measurement",predicate:"measures",label:"measures",claims:[context.claims[0].id]}]};
      else if (prompt.includes("remove overstatements")) obj={concepts:["verification","measurement"],
        types:["research","study","result"],parents:[{child:"study",parent:"research"}],
        edges:context.edges.map(({source,target,predicate})=>({source,target,predicate})),intro:output};
      else obj={answer:output+" [1]",citations:[1]};
      return Response.json({choices:[{message:{content:JSON.stringify(obj)}}]});
    }
    throw new Error("Unplanned outbound request " + url.origin);
  },
});
const db=await mf.getD1Database("DB");
const sql=await readFile(new URL("drizzle/0000_workspace.sql",root),"utf8");
await db.batch(sql.split("--> statement-breakpoint").map(stmt=>db.prepare(stmt.trim())));

const request=(path,{owner="owner-a",body,headers={}}={})=>mf.dispatchFetch(domain+path,{
  method:body===undefined?"GET":"POST",
  headers:{...(owner?{"oai-authenticated-user-id":owner}:{}),...(body===undefined?{}:{"Content-Type":"application/json","X-Review-Request":"1"}),...headers},
  body:body===undefined?undefined:JSON.stringify(body),
});
async function data(path,options) {
  const response=await request(path,options);
  const object=await response.json();
  assert.ok(response.ok,JSON.stringify(object));
  return object;
}
const post=(path,body,options={})=>data("/api/"+path,{...options,body});
const state=(id=1,owner)=>data("/api/state?project="+id,{owner});
async function waitJob(project,job,owner) {
  const expiry=Date.now()+17_000;
  do {
    const current=(await data("/api/jobs?project="+project,{owner})).find(j=>j.id===job);
    if (["done","failed"].includes(current?.state)) return current;
    await delay(55);
  } while (Date.now()<expiry);
  throw new Error("Timed out waiting for job "+job);
}

try {
  await test("serves real assets and protects per-owner records and write routes",async()=>{
    assert.match(await (await request("/",{owner:null})).text(),/app.js/);
    assert.equal((await request("/icons/revision.svg",{owner:null})).status,200);
    assert.equal((await request("/selection-terms.js",{owner:null})).status,200);
    assert.equal((await request("/gallery.js",{owner:null})).status,200);
    assert.equal((await request("/pilot-slides.js",{owner:null})).status,404);
    const css=await request("/styles.css",{owner:null});
    assert.equal(css.headers.get("X-Content-Type-Options"),"nosniff");
    assert.match(await css.text(),/mobile-decisions/);
    assert.equal((await request("/api/state",{owner:null})).status,401);
    assert.deepEqual((await state()).projects,[]);
    assert.equal((await state(1,"owner-b")).project,null);
    await post("projects",{language:"en",title:"Owner A review"});
    const a=await state();
    assert.deepEqual(a.papers,[]);
    const newB=await post("projects",{language:"ru",title:"Owner B private review"},{owner:"owner-b"});
    const home=await data("/api/state?home=1");
    assert.equal(home.project,null);
    assert.deepEqual(home.projects.map(p=>p.title),["Owner A review"]);
    assert.equal(home.papers,undefined);
    assert.equal((await state(1,"owner-b")).project.id,newB.id);
    assert.equal((await request("/api/state?project="+newB.id)).status,404);
    assert.equal((await request("/api/undo",{body:{project:a.project.id},headers:{"X-Review-Request":"0"}})).status,403);
    assert.equal((await request("/api/undo",{body:{project:a.project.id},headers:{Origin:"https://other.invalid"}})).status,403);
    const routes=a.capabilities;
    assert.equal(routes.nativeAgents,false);
    assert.deepEqual(routes.embeddings,["lexical"]);
  });

  await test("deletion requires ownership and a current title and preserves other projects",async()=>{
    const title="Remove only this project";
    const {id:project}=await post("projects",{language:"en",title});
    const body={project,confirmTitle:title};
    assert.equal((await request("/api/delete-project",{body,owner:"owner-b"})).status,404);
    assert.equal((await request("/api/delete-project",{body:{...body,confirmTitle:"stale"}})).status,400);
    await post("delete-project",body);
    assert.equal((await request("/api/state?project="+project)).status,404);
    assert.equal((await state()).project.title,"Owner A review");
  });

  await test("sizes count distinct incoming citations and exclude related and unselected papers",()=>{
    const works=[
      {id:"a",arxiv:"2106.09685v2",status:"include",title:"A foundational paper on low-rank adaptation"},
      {id:"b",status:"include",title:"QLoRA: Efficient Finetuning of Quantized LLMs",authors:["Tim Dettmers"],year:2023},
      {id:"c",status:"include",title:"Extension"},
      {id:"d",status:"inbox",title:"Unscreened"}
    ];
    const links=[{source:"a",target:"c",kind:"related"},{source:"d",target:"a",kind:"cites"}];
    const data={a:{record:{citationCount:500}},
      b:{record:{citationCount:12,references:[{externalIds:{ArXiv:"2106.09685"}}]},bibliography:"arXiv:2106.09685"},
      c:{bibliography:"Tim Dettmers et al. QLoRA: Efficient finetuning of quantized language models. 2023."}};
    let graph=citationGraph(works,links,data);
    assert.equal(graph.global,false);
    assert.deepEqual(graph.nodes.map(n=>n.sizeCount),[1,1,0]);
    assert.deepEqual(graph.edges.filter(e=>e.kind==="cites").map(e=>[e.source,e.target]),[["b","a"],["c","b"]]);
    data.c.record={citationCount:0};
    data.c.bibliography=data.c.bibliography.replace("2023","2020");
    graph=citationGraph(works,links,data);
    assert.equal(graph.global,true);
    assert.deepEqual(graph.nodes.map(n=>n.sizeCount),[500,12,0]);
    assert.deepEqual(graph.nodes.map(n=>n.internal),[1,0,0]);
  });

  await test("keeps distinct same-title works and lets editors page a pinned source",async()=>{
    const {id:project}=await post("projects",{language:"ru",title:"Regression review"});
    const a=await post("papers",{project,title:"Shared title",identifier:"https://example.test/a"});
    const b=await post("papers",{project,title:"Shared title",identifier:"https://example.test/b"});
    assert.notEqual(a.id,b.id);
    await post("decision",{project,paper:a.id,status:"inbox",note:"Editorial note"});
    assert.equal((await state(project)).decisions[0].noteOnly,true);
    const text=Array.from({length:20},(_,i)=>`Passage ${i+1}`).join("\n\n");
    await post("source",{project,paper:a.id,text,url:"https://example.test/a"});
    const route=`/api/source?project=${project}&paper=${a.id}`;
    const first=await data(route);
    await post("source",{project,paper:a.id,text:"Second revision",url:"https://example.test/a"});
    const last=await data(`${route}&offset=12&version=${first.version}`);
    assert.equal(last.offset,12);
    assert.equal(last.total,20);
    assert.equal(last.blocks.at(-1).text,"Passage 20");
    const verify={provider:"api",model:"audit",baseUrl:"https://models.fixture.test/v1",keyEnv:"REVIEW_FIXTURE_API_KEY"};
    await post("settings",{project,language:"ru",verify});
    const {slides}=await post("slides",{project,paper:a.id});
    assert.equal(slides.length,5);
    assert.match(slides[0],/Проверяемое/);
    assert.equal(observed.at(-1).context.text,"Second revision");
    assert.equal((await request("/api/photos",{body:{project,paper:a.id,slides}})).status,400);
    const invalid=await request("/api/papers",{body:{project,identifier:"invalid publication identifier",title:"Invalid"}});
    assert.equal(invalid.status,400);
    assert.equal((await invalid.json()).code,"invalid_paper_identifier");
  });

  await test("preserves concurrent decisions, undo, source versions and graph retrieval",async()=>{
    const {id:project}=await post("projects",{language:"en",title:"Concurrent review"});
    for (let i=0;i<3;i++) await post("papers",{project,title:"Paper "+i,identifier:"https://example.test/"+i});
    const a=await state(project);
    const inbox=a.papers.filter(p=>p.status==="inbox");
    await Promise.all(inbox.slice(0,3).map(p=>post("decision",{project:a.project.id,paper:p.id,status:"later",note:p.title})));
    const moved=await state(a.project.id);
    assert.equal(moved.decisions.length,3);
    await post("undo",{project:a.project.id});
    assert.equal((await state(a.project.id)).decisions.length,2);
    const p=inbox[0];
    await post("decision",{project,paper:p.id,status:"include"});
    await post("source",{project:a.project.id,paper:p.id,text:quote,url:p.url});
    const route="/api/source?project="+a.project.id+"&paper="+encodeURIComponent(p.id);
    const primary=await data(route);
    await post("source",{project:a.project.id,paper:p.id,text:quote+" with a distinct appendix.",url:p.url});
    assert.equal((await data(route+"&version="+primary.version)).blocks[0].text,quote);
    assert.notEqual((await data(route)).version,primary.version);
    const result=await data("/api/search?project="+a.project.id+"&q=distinct+appendix");
    assert.ok(result.matches.some(r=>r.type==="source"&&r.block==="p1-1"));
    assert.ok(result.citations.every(r=>a.papers.some(p=>p.id===r.paper)));
  });

  await test("packs larger reviews without losing claims or overfilling long batches",()=>{
    const claims=Array.from({length:72},(_,i)=>({id:"p"+i,paper:"paper"+i,terms:["speed"],quote}));
    assert.deepEqual(synthesisGroups(claims).map(g=>g.length),[24,24,24]);
    const long=claims.map(c=>({...c,quote:quote.repeat(100)}));
    const groups=synthesisGroups(long);
    assert.ok(groups.every(g=>g.length<=6));
    assert.deepEqual(groups.flat().map(c=>c.id).sort(),long.map(c=>c.id).sort());
  });

  await test("reviews all 14 papers without conflating the term index with audited definitions",async()=>{
    const verify={provider:"api",model:"audit",baseUrl:"https://models.fixture.test/v1",keyEnv:"REVIEW_FIXTURE_API_KEY"};
    const {id:project}=await post("projects",{language:"en",title:"Verified measurement",verify});
    for (let i=0;i<14;i++) {
      const url="https://example.test/term-"+i;
      const {id:paper}=await post("papers",{project,title:"Study "+i,identifier:url});
      await post("source",{project,paper,text:quote,url,fullText:true});
      await post("decision",{project,paper,status:"include"});
    }
    const {id}=await post("jobs",{project,kind:"build"});
    const job=await waitJob(project,id);
    assert.equal(job.state,"done",JSON.stringify(job));
    const {review}=await state(project);
    assert.equal(review.inspected.length,14);
    assert.equal(review.coverage.supported,14);
    assert.equal(review.termIndex.experiment.length,14);
    assert.equal(review.termIndex.evidence.length,14);
    assert.equal(review.concepts.length,2);
    assert.equal(review.supporting.length,12);
    assert.equal(review.edges.length,1);
    assert.equal(review.edges[0].claims.length,2);
    const exported=await (await request("/api/export?project="+project)).text();
    assert.match(exported,/## Terms in verified claims/);
    assert.match(exported,/## Verified evidence outside definitions/);
    assert.match(exported,/Study 13/);
  });

  await test("requires full texts, reads every part and reports missing included papers",async()=>{
    const verify={provider:"api",model:"audit",baseUrl:"https://models.fixture.test/v1",keyEnv:"REVIEW_FIXTURE_API_KEY"};
    const {id:project}=await post("projects",{language:"en",title:"Complete text",verify});
    const add=async title=>{
      const {id:paper}=await post("papers",{project,title,identifier:"https://example.test/"+title,abstract:quote});
      await post("decision",{project,paper,status:"include"});
      return paper;
    };
    const paper=await add("Whole"), missing=await add("Unavailable");
    await post("source",{project,paper:missing,text:quote});
    const before=observed.length;
    const job=await post("jobs",{project,kind:"build"});
    assert.equal((await waitJob(project,job.id)).data.code,"fulltext_required");
    assert.equal(observed.length,before);
    const blocks=Array.from({length:33},(_,i)=>quote+" section "+i+" "+"example ".repeat(128));
    await post("source",{project,paper,text:blocks.join("\n\n"),fullText:true});
    await post("source",{project,paper,text:"Shorter excerpt for search"});
    const retry=await post("jobs",{project,kind:"build"});
    const done=await waitJob(project,retry.id);
    assert.equal(done.state,"done",JSON.stringify(done));
    const {review}=await state(project);
    assert.deepEqual(review.inspected,[paper]);
    assert.deepEqual(review.omitted,[missing]);
    assert.equal(review.coverage.blocks,blocks.length);
    assert.ok(review.coverage.parts>1);
    const sent=observed.slice(before).flatMap(r=>r.context.blocks||[]);
    assert.deepEqual(sent.map(b=>b.text),blocks.map(b=>b.trim()));
    assert.match(await (await request("/api/export?project="+project)).text(),/Missing full text: Unavailable/);
  });

  await test("reconciles synonyms while preserving evidence, distinct meanings and typed edges",()=>{
    const concepts=["x","y","z"].map(id=>({id,title:id,definition:id,evidence:[{id}]}));
    const review={concepts,edges:[{source:"y",target:"z",claims:["y"],label:"uses"}]};
    reconcileConcepts(review,concepts,{groups:[{ids:["x","bogus"]},{ids:["y","z"]},{ids:["x","y"]}]});
    assert.deepEqual(review.concepts.map(c=>c.id),["x","z"]);
    assert.deepEqual(review.concepts[0].aliases,["y"]);
    assert.equal(review.concepts[0].evidence.length,2);
    assert.equal(review.edges[0].source,"x");
  });

  await test("runs new-topic discovery, literature expansion, evidence verification, audit and export in D1",async()=>{
    const search={provider:"api",model:"find",baseUrl:"https://models.fixture.test/v1",keyEnv:"REVIEW_FIXTURE_API_KEY"};
    const verify={...search,model:"audit"};
    const created=await post("projects",{title:"Дебаты и проверка",question:"Как верифицировать результаты дебатов?",language:"ru",search,verify});
    const project=created.id;
    assert.deepEqual((await data("/api/catalog?project="+project)).models,["audit","find"]);
    const research=await post("jobs",{project,kind:"research"});
    const found=await waitJob(project,research.id);
    assert.equal(found.state,"done",JSON.stringify(found));
    assert.equal(found.data.added,2);
    const corpus=await state(project);
    assert.equal(corpus.links.length,1);
    assert.ok(corpus.papers.every(p=>p.status==="inbox"));
    const first="arxiv:2305.14325";
    await post("decision",{project,paper:first,status:"include",note:"Критерии соблюдены"});
    const build=await post("jobs",{project,kind:"build"});
    const built=await waitJob(project,build.id);
    assert.equal(built.state,"done",JSON.stringify(built));
    const review=(await state(project)).review;
    assert.equal(review.title,"Проверяемое свидетельство");
    assert.equal(review.concepts.length,2);
    assert.equal(review.ontology.types.find(type=>type.id==="study").parent,"research");
    assert.deepEqual(review.ontology.signatures,[{predicate:"measures",label:"measures",domain:"study",range:"result",support:1,confidence:1}]);
    const evidence=review.concepts[0].evidence[0];
    assert.equal(evidence.kind,"fulltext");
    assert.equal(evidence.quote,quote);
    assert.match(evidence.url,/arxiv\.org\/html\/2305\.14325v2#methods/);
    assert.equal(review.stale,false);
    const searchResults=await data("/api/search?project="+project+"&q=свидетельство");
    assert.ok(searchResults.citations.length);
    const requested=await post("jobs",{project,kind:"answer",q:"свидетельство"});
    assert.equal((await waitJob(project,requested.id)).data.answer,"Проверяемое свидетельство [1]");
    assert.equal((await state(project)).lastAnswer.answer,"Проверяемое свидетельство [1]");
    assert.ok(observed.some(x=>x.model==="find"&&x.prompt.includes("bibliographic searches")));
    assert.ok(observed.some(x=>x.model==="audit"&&x.prompt.includes("remove overstatements")));
    assert.ok(observed.some(x=>x.context.argumentProfiles?.study?.["subject: measures"]===1));
    const exportText=await (await request("/api/export?project="+project)).text();
    assert.match(exportText,/## Проверяемое свидетельство/);
    assert.match(exportText,/### Как это работает\n\nПроверка\./);
    assert.match(exportText,/### Нюансы и границы применимости\n\nОграничение\./);
    assert.match(exportText,/2305\.14325v2#methods/);
    assert.match(exportText,/## Онтология/);
    await post("settings",{project,language:"en",search,verify,embedding:"lexical"});
    assert.equal((await state(project)).review,null);
    assert.equal((await state(project)).lastAnswer,null);
    const rebuild=await post("jobs",{project,kind:"build"});
    assert.equal((await waitJob(project,rebuild.id)).state,"done");
    assert.equal((await state(project)).review.title,"Verified evidence");
    await post("decision",{project,paper:first,status:"exclude"});
    assert.equal((await state(project)).review.stale,true);
    assert.equal((await data("/api/search?project="+project+"&q=evidence")).citations.length,0);
  });

  await test("filters focused title matches, skips known records and follows external papers once",async()=>{
    const {id:project}=await post("projects",{language:"en",title:"Evidence"});
    const search=async(intent,query)=>{
      const {id}=await post("jobs",{project,kind:"discover",intent,query});
      const job=await waitJob(project,id);
      assert.equal(job.state,"done",JSON.stringify(job));
      return job.data.added;
    };
    assert.equal(await search("title","Molecular chemistry"),0);
    assert.equal(await search("title","Debate"),1);
    assert.equal(await search("topic"),0);
    const paper="arxiv:2305.14325";
    const decision={project,paper,status:"external",findSimilar:true};
    const {searchJob}=await post("decision",decision);
    assert.ok(searchJob);
    assert.equal((await post("decision",{...decision,note:"Updated"})).searchJob,undefined);
    const completed=await waitJob(project,searchJob);
    assert.equal(completed.data.added,1,JSON.stringify(completed));
    assert.deepEqual((await state(project)).papers.map(p=>p.status),["external","inbox"]);
    const next=await post("jobs",{project,kind:"discover",intent:"topic"});
    assert.ok((await post("cancel-search",{project,job:next.id})).cancelled);
    assert.equal((await data("/api/jobs?project="+project))[0].state,"cancelled");
  });

  await test("rejects entity declarations, fabricated quotations, invalid citations and untrusted endpoints",async()=>{
    const item=parseAtom(atom(["2305.14325v2"]))[0];
    assert.equal(item.title,"Debate & Evidence");
    assert.throws(()=>parseAtom('<!DOCTYPE feed [<!ENTITY x "x">]><feed>&x;</feed>'));
    const source={url:"https://example.test",blocks:[{id:"p1",text:quote}],version:"digest"};
    assert.deepEqual(claimsFrom({claims:[{block:"p1",quote:"fabricated claim that is unsupported",claim:"Invented"}]},item,source),[]);
    assert.throws(()=>groundedAnswer({answer:"Fabricated [2]",citations:[2]},{citations:[{n:1}]}));
    assert.throws(()=>groundedAnswer({answer:"Uncited fabrication",citations:[]},{citations:[{n:1}]}));
    const concepts=[{id:"s",classId:"type"},{id:"t",classId:"type"}];
    const endpoints={source:"s",target:"t"};
    const typed={...endpoints,predicate:"measures",label:"Measures"};
    const review={concepts,types:[{id:"type",label:"Type"}],edges:[typed]};
    const audit={concepts:["s","t"],types:["type"],edges:[endpoints]};
    assert.equal(auditReview(structuredClone(review),audit).edges.length,1);
    review.edges.push({...typed,predicate:"supports"});
    assert.deepEqual(auditReview(structuredClone(review),audit).edges,[]);
    assert.deepEqual(auditReview(review,{...audit,edges:[typed]}).edges,[typed]);
    const rejected=await request("/api/settings",{body:{project:1,language:"en",search:{
      provider:"api",model:"m",baseUrl:"https://untrusted-domain.invalid",keyEnv:"REVIEW_FIXTURE_API_KEY"}}});
    assert.equal(rejected.status,400);
  });
} finally { await mf.dispose(); }
