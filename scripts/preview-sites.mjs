import {Miniflare} from "miniflare";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {createServer} from "node:http";
import {Readable} from "node:stream";

const args=process.argv.slice(2);
const portIndex=args.indexOf("--port");
const port=Number(portIndex>=0?args[portIndex+1]:process.env.PORT||5173);
if (!Number.isInteger(port)||port<1||port>65535) throw new Error("Invalid preview port");
await import("./build-sites.mjs");
const location = new URL("../",import.meta.url);
const mf=new Miniflare({modules:true,scriptPath:fileURLToPath(new URL("dist/server/index.js",location)),
  d1Databases:{DB:"review-preview"}, compatibilityDate:"2026-07-30"});
const db=await mf.getD1Database("DB");
const schema=await readFile(new URL("drizzle/0000_workspace.sql",location),"utf8");
await db.batch(schema.split("--> statement-breakpoint").map(s=>db.prepare(s.trim())));
const proxy=createServer(async (req,res)=>{
  try {
    const local="http://127.0.0.1:"+port;
    const headers=new Headers(req.headers);
    headers.set("oai-authenticated-user-id","local-preview-owner");
    if (headers.has("Origin")) headers.set("Origin",local);
    const options={method:req.method,headers};
    if (!["GET","HEAD"].includes(req.method)) {
      options.body=Readable.toWeb(req);
      options.duplex="half";
    }
    const result=await mf.dispatchFetch(new URL(req.url,local),options);
    res.writeHead(result.status,Object.fromEntries(result.headers));
    if (result.body) Readable.fromWeb(result.body).pipe(res);
    else res.end();
  } catch (error) { res.writeHead(500).end(error.message); }
});
proxy.listen(port,"0.0.0.0",()=>console.log("Local: http://localhost:"+port));
for (const name of ["SIGINT","SIGTERM"]) process.on(name,()=>proxy.close(async ()=>{await mf.dispose();process.exit(0);}));
