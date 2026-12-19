import {build} from "esbuild";
import {fileURLToPath} from "node:url";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {cpSync,readFileSync,writeFileSync,mkdirSync,mkdtempSync,readdirSync,copyFileSync} from "node:fs";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const {ANDROID_HOME:sdk,JAVA_HOME:jdk,REVISION_KEYSTORE:ks,REVISION_KEY_PASSWORD:pass}=process.env;
if (!sdk||!jdk||!ks||!pass) throw Error("Set ANDROID_HOME, JAVA_HOME, REVISION_KEYSTORE and REVISION_KEY_PASSWORD");
const bt=join(sdk,"build-tools","36.0.0"), android=join(sdk,"platforms","android-36","android.jar");
const work=mkdtempSync(join(tmpdir(),"revision-apk-")), assets=join(work,"assets");
const classes=join(work,"classes"), dex=join(work,"dex");
for (const dir of [assets,classes,dex,"dist"]) mkdirSync(dir,{recursive:true});
const run=(bin,...args)=>execFileSync(bin+(process.platform==="win32"?".exe":""),args,{stdio:"inherit",cwd:work});
const tool=(name,...args)=>run(join(bt,name),...args);
const java=(name,...args)=>run(join(jdk,"bin",name),...args);
const base=resolve("android"), manifest=join(base,"AndroidManifest.xml");
const version=readFileSync(manifest,"utf8").match(/android:versionName="([\d.]+)"/)[1];
const apk=resolve("dist","Revision-"+version+"-android.apk");
copyFileSync("web/index.html",join(assets,"index.html"));
copyFileSync(join(base,"providers.json"),join(assets,"providers.json"));
copyFileSync(join(base,"node_modules/sql.js/dist/sql-wasm.wasm"),join(assets,"sql-wasm.wasm"));
const notices=["LICENSE","THIRD_PARTY_NOTICES"];
for (const dir of [".","android"]) {
  const {packages}=JSON.parse(readFileSync(join(dir,"package-lock.json"),"utf8"));
  for(const [path,pkg] of Object.entries(packages)) if(path&&!pkg.dev) notices.push(join(dir,path,"LICENSE"));
}
writeFileSync(join(assets,"NOTICES.txt"),notices.map(file=>file+"\n"+readFileSync(file,"utf8")).join("\n\n"));
writeFileSync(join(assets,"styles.css"),["web/styles.css","android/mobile.css"].map(f=>readFileSync(f,"utf8")).join("\n"));
await build({entryPoints:["android/start.mjs"],outfile:join(assets,"app.js"),bundle:true,minify:true,
  platform:"browser",format:"esm",target:"chrome110",loader:{".sql":"text"},legalComments:"inline",
  plugins:[{name:"local-assets",setup(b){
    b.onResolve({filter:/^virtual:assets$/},()=>({path:"assets",namespace:"empty"}));
    b.onLoad({filter:/.*/,namespace:"empty"},()=>({contents:"export default {}"}));
  }}]});
// AAPT2 on Windows cannot open some Unicode paths. Keep its inputs in the build directory.
cpSync(join(base,"res"),join(work,"res"),{recursive:true});
copyFileSync(manifest,join(work,"AndroidManifest.xml"));
tool("aapt2","compile","--dir","res","-o","resources.zip");
tool("aapt2","link","-o","base.apk","--manifest","AndroidManifest.xml","-I",android,"-A",assets,"--java","generated","resources.zip");
const files=readdirSync("android/src").filter(f=>f.endsWith(".java")).map(f=>join(base,"src",f));
java("javac","-encoding","UTF-8","--release","8","-classpath",android,"-d",classes,
  "generated/io/github/mixlazer/revision/R.java",...files);
java("jar","cf","classes.jar","-C",classes,".");
java("java","-cp",join(bt,"lib/d8.jar"),"com.android.tools.r8.D8","--min-api","28","--lib",android,"--release","--output",dex,"classes.jar");
// Windows AAPT2 writes nested asset names with backslashes. jar keeps Android paths portable.
for (const file of ["icons/revision.svg","cards/paper.svg"]) cpSync("web/"+file,join(assets,file));
java("jar","uf","base.apk","-C",dex,"classes.dex","-C",work,"assets/icons","-C",work,"assets/cards");
tool("zipalign","-p","4","base.apk","aligned.apk");
const sign=(...a)=>java("java","-jar",join(bt,"lib/apksigner.jar"),...a);
sign("sign","--ks",resolve(ks),"--ks-pass","env:REVISION_KEY_PASSWORD","--v4-signing-enabled","false","--out",apk,"aligned.apk");
sign("verify","--verbose","--print-certs",apk);
console.log(apk);
