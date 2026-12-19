import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import initSqlJs from "sql.js";
import {adapter} from "./database.mjs";
import "../scripts/build-sites.mjs";

const {default:worker}=await import("../dist/server/index.js");
const SQL=await initSqlJs();
const schema=await readFile(new URL("../drizzle/0000_workspace.sql",import.meta.url),"utf8");
const providers=JSON.parse(await readFile(new URL("./providers.json",import.meta.url),"utf8"));

test("Android storage, provider catalog, slides, audit and export survive restart",async t=>{
  let snapshot;
  const open=()=>{
    const sql=new SQL.Database(snapshot);
    if (!snapshot) sql.run(schema);
    return adapter(sql,bytes=>{snapshot=bytes;});
  };
  const env={DB:open(),android:true};
  const baseUrl=providers.DeepSeek;
  const config={provider:"api",baseUrl,model:"example"};
  const quote="Direct measurements showed lower memory usage";
  const replies=[];
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    assert.ok(Object.values(providers).includes(new URL(url).href.replace(/\/(models|chat\/completions)$/,"")));
    assert.equal(opts.headers.Authorization,undefined);
    if(url.endsWith("/models"))return Response.json({data:[{id:"example"}]});
    assert.equal(url,baseUrl+"/chat/completions");
    const {messages,model}=JSON.parse(opts.body);
    assert.equal(model,"example");
    const [prompt,raw]=messages[0].content.split("\nInput JSON:\n");
    const data=JSON.parse(raw);
    let answer;
    if(prompt.includes("illustrated reading guide")) answer={tag:"Memory",slides:Array.from({length:7},(_,i)=>quote+" "+i)};
    else if(prompt.includes("Read every supplied block")) answer={claims:[{quote,block:data.blocks[0].id,claim:quote,terms:["Memory"]}]};
    else if(prompt.includes("Independently assess")) answer={verdicts:data.claims.map(c=>({id:c.id,status:"supported",reason:"Exact match",terms:["Memory"]}))};
    else if(prompt.includes("stable ASCII slug")) answer={title:"Checking memory",intro:quote,concepts:[{id:"ram",title:"Memory",definition:quote,claims:[data.claims[0].id]}]};
    else if(prompt.includes("remove overstatements")) answer={concepts:["ram"],intro:quote};
    else throw Error("Unexpected model request");
    replies.push(answer);
    return Response.json({choices:[{message:{content:JSON.stringify(answer)}}]});
  });
  const call=async(path,data,status=200)=>{
    const waiting=[];
    const headers={"oai-authenticated-user-id":"local","Content-Type":"application/json","X-Review-Request":"1"};
    const request=new Request("https://appassets.androidplatform.net/api/"+path,{method:data?"POST":"GET",headers,body:JSON.stringify(data)});
    const response=await worker.fetch(request,env,{waitUntil:p=>waiting.push(p)});
    await Promise.all(waiting);
    const value=path.startsWith("export")?await response.text():await response.json();
    assert.equal(response.status,status,JSON.stringify(value).slice(0,300));
    return value;
  };
  for (const base of Object.values(providers)) {
    const result=await call("catalog?provider=api&baseUrl="+encodeURIComponent(base));
    assert.deepEqual(result.models,["example"]);
  }
  await call("projects",{title:"blocked",language:"en",verify:{provider:"codex"}},400);
  const {id:project}=await call("projects",{title:"LoRA",language:"en",verify:config});
  const {id:paper}=await call("papers",{project,identifier:"https://example.org/paper",title:"Testing",abstract:quote});
  await call("source",{project,paper,fullText:true,text:quote+" in a comparison of two test models."});
  await call("decision",{project,paper,status:"include",note:""});
  assert.equal((await call("slides",{project,paper})).slides.length,7);
  const {id}=await call("jobs",{project,kind:"build"});
  for(let i=0;i<20;i++){
    const job=(await call("jobs?project="+project)).find(j=>j.id===id);
    assert.notEqual(job.state,"failed",JSON.stringify(job));
    if(job.state==="done")break;
  }
  env.DB=open();
  const state=await call("state?project="+project);
  assert.equal(state.capabilities.exportPicker,true);
  assert.equal(state.review.concepts[0].evidence[0].quote,quote);
  assert.match(await call("export?project="+project),/Checking memory/);
  assert.equal(replies.length,5);
  await call("delete-project",{project,confirmTitle:"LoRA"});
  assert.equal((await call("state?home=1")).projects.length,0);
  const result=await env.DB.prepare("SELECT count(*) AS n FROM workspace_source").bind().first();
  assert.equal(result.n,0);
});
