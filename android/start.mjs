import initSqlJs from "sql.js";
import worker from "../sites/worker.mjs";
import {openDatabase} from "./database.mjs";
import schema from "../drizzle/0000_workspace.sql";
import providers from "./providers.json";

const device=window.RevisionDevice, pending=new Map();
let serial=0;
window.revisionReply=(id,status,text)=>{
  const done=pending.get(id);
  pending.delete(id);
  if(done) done({status,text});
};
function call(name,...params) {
  return new Promise((resolve,reject)=>{
    const id=++serial;
    pending.set(id,resolve);
    try { device[name](id,...params); }
    catch(error){pending.delete(id);reject(error);}
  });
}

async function start() {
  const wasm=await fetch("/sql-wasm.wasm");
  const DB=await openDatabase(await initSqlJs({wasmBinary:await wasm.arrayBuffer()}),schema);
  const env={DB,android:true};
  const ctx={waitUntil(promise){promise.catch(error=>console.error(error.name));}};
  const remote=async(url,options={})=>{
    const {status,text}=await call("request",String(url),options.body??null);
    if(!status) throw new TypeError("Network unavailable");
    return new Response(status===200?text:null,{status});
  };
  async function request(path,options={}) {
    const headers=new Headers(options.headers);
    headers.set("oai-authenticated-user-id","local");
    return worker.fetch(new Request(new URL(path,location.origin),{...options,headers}),env,ctx);
  }
  window.fetch=async(path,options)=>{
    const url=new URL(path,location.origin);
    if(url.origin!==location.origin) return remote(url,options);
    if(url.pathname==="/api/save-export") {
      url.pathname="/api/export";
      const res=await request(url);
      if(!res.ok) return res;
      const {status}=await call("save",await res.text());
      return status>=400 ? Response.json({error:"Export failed"},{status}) : Response.json({saved:status===200});
    }
    return request(url,options);
  };
  window.revisionMobile={providers,hasKey:base=>device.hasKey(base),edit:(base,language)=>call("editKey",base,language)};
  await import("../web/app.js");
}
start().catch(e=>{
  console.error(e.name,e.message);
  document.getElementById("content").textContent=navigator.language.startsWith("ru")?
    "Не удалось открыть локальную базу. Проверьте свободное место и обновите Android System WebView.":
    "Cannot open local storage. Check free space and update Android System WebView.";
});
