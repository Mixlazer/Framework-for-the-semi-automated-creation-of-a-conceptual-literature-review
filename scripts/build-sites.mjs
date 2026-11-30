import {build} from "esbuild";
import {access,mkdir,readdir,readFile,writeFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {join,relative} from "node:path";

const root=fileURLToPath(new URL("../",import.meta.url));
const web=join(root,"web"), out=join(root,"dist/server");
const media={".html":"text/html; charset=UTF-8",".css":"text/css; charset=UTF-8",
  ".js":"text/javascript; charset=UTF-8",".svg":"image/svg+xml"};
async function assets(dir) {
  const values={};
  for (const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
    const file=join(dir,entry.name);
    if (entry.isDirectory()) Object.assign(values,await assets(file));
    else {
      const ext=entry.name.slice(entry.name.lastIndexOf("."));
      if (media[ext]) values["/"+relative(web,file).replaceAll("\\","/")]={type:media[ext],content:await readFile(file,"utf8")};
    }
  }
  return values;
}
const entries=await assets(web);
if (!entries["/index.html"]||!entries["/app.js"]) throw new Error("Missing required application assets");
await mkdir(out,{recursive:true});
await build({entryPoints:[join(root,"sites/worker.mjs")],outfile:join(out,"index.js"),absWorkingDir:root,
  bundle:true,format:"esm",platform:"browser",target:"es2022",minify:true,legalComments:"linked",
  plugins:[{name:"inline-web",setup(b){
    b.onResolve({filter:/^virtual:assets$/},args=>({path:args.path,namespace:"review-assets"}));
    b.onLoad({filter:/.*/,namespace:"review-assets"},()=>({contents:"export default "+JSON.stringify(entries),loader:"js"}));
  }}]});
const manifest=join(root,".openai/hosting.json");
try {
  await access(manifest);
  await mkdir(join(root,"dist/.openai"),{recursive:true});
  await writeFile(join(root,"dist/.openai/hosting.json"),await readFile(manifest));
} catch (error) {
  if (error.code!=="ENOENT") throw error;
}
