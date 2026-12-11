import {spawn, execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {createServer} from "node:http";
import {createReadStream} from "node:fs";
import {copyFile, mkdir, mkdtemp, readFile, readdir, realpath, writeFile, access, appendFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {connect} from "../packages/daemon/dist/test/client.js";
const scratch=await mkdtemp(join(tmpdir(),"unimux-upgrade-")), native=resolve("packages/ui/src-tauri"), bundle=join(native,"target/release/bundle"), windows=process.platform==="win32";
const key=join(process.env.RUNNER_TEMP,"update-test.key");
const dir=join(bundle,windows?"nsis":"macos");
const target=(await readdir(dir)).find(n=>n.endsWith(windows?".exe":".app.tar.gz"));
const sig=(await readFile(join(dir,target+".sig"),"utf8")).trim(), payload=join(scratch,target);
await copyFile(join(dir,target),payload);
const v=JSON.parse(await readFile(join(native,"tauri.conf.json")));
const targetVersion=v.version;
const targetApp=join(process.env.RUNNER_TEMP,windows?"Installed Unimux/unimux-ui.exe":"Installed Unimux.app/Contents/MacOS/unimux-ui");
const targetHash=createHash("sha256").update(await readFile(targetApp)).digest("hex");
const server=createServer((req,res)=>{
 if(req.url.startsWith("/trace?")){console.log("Webview",new URL(req.url,"http://fixture").searchParams.get("state"));res.writeHead(204);res.end();return}
 console.log("Feed request",req.url);
 if(req.url==="/package"){createReadStream(payload).pipe(res);return}
 const url="http://127.0.0.1:"+server.address().port+"/package";
 res.setHeader("Content-Type","application/json");res.end(JSON.stringify({version:targetVersion,platforms:{[(windows?"windows":"darwin")+"-"+(process.arch==="arm64"?"aarch64":"x86_64")]:{url,signature:sig}}}));
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const build=()=>new Promise((ok,fail)=>spawn("pnpm run release:build",{shell:true,stdio:"inherit",env:{...process.env,TAURI_SIGNING_PRIVATE_KEY:key,TAURI_SIGNING_PRIVATE_KEY_PASSWORD:""}}).once("exit",c=>c?fail(Error("build "+c)):ok()));
const wait=async(fn,ms=100000)=>{const until=Date.now()+ms;let last;while(Date.now()<until){try{return await fn()}catch(e){last=e;await delay(200)}}throw last};
let ui,client;
try{
 const cfg=JSON.parse(await readFile(join(native,"tauri.official.conf.json")));
 cfg.plugins.updater.endpoints=["http://127.0.0.1:"+server.address().port+"/feed/{{current_version}}"];
 cfg.plugins.updater.dangerousInsecureTransportProtocol=true;
 await writeFile(join(native,"tauri.official.conf.json"),JSON.stringify(cfg));
 v.version="0.1.0";await writeFile(join(native,"tauri.conf.json"),JSON.stringify(v));
 // Drive the real Settings action in the isolated baseline app after the fixture session is saved.
 const trace=`const trace=(state)=>{const img=new Image();img.src="http://127.0.0.1:${server.address().port}/trace?state="+encodeURIComponent(state)};`;
 await appendFile("packages/ui/src/main.tsx", '\n'+trace+'setTimeout(()=>{trace("workspace mounted");void import("./settings/host").then(m=>m.openSettings()).then(()=>trace("settings opened"),e=>trace(String(e)))},1000);\n');
 await appendFile("packages/ui/src/settings/main.tsx", '\n'+trace+`let previous="";
 const report=setInterval(()=>{const current=document.body.innerText.slice(-400);if(current!==previous){trace(current);previous=current}},500);
 const clickUpdate=setInterval(()=>{const button=[...document.querySelectorAll("button")].find(b=>b.textContent==="Restart to update");if(button){clearInterval(clickUpdate);setTimeout(()=>{trace("requesting restart");button.click()},15000)}},200);\n`);
 await build();
 const install=join(scratch,windows?"install":"unimux.app");
 if(windows){const file=(await readdir(dir)).find(n=>n.endsWith(".exe")&&n.includes("0.1.0"));execFileSync(join(dir,file),["/S","/D="+install],{stdio:"inherit"});}
 else{execFileSync("ditto",[join(dir,"unimux.app"),install]);}
 const app=await realpath(join(install,windows?"unimux-ui.exe":"Contents/MacOS/unimux-ui"));
 const hash=async()=>createHash("sha256").update(await readFile(app)).digest("hex");
 if(await hash()===targetHash)throw Error("Baseline and target must differ");
 // NSIS relaunches through Explorer with the logged-in user’s standard environment.
 const stateRoot=windows?process.env.LOCALAPPDATA:scratch;
 const env=windows?process.env:{...process.env,XDG_STATE_HOME:scratch};
 console.log("Launching baseline",app);ui=spawn(app,[],{cwd:scratch,env,stdio:"inherit"});
 ui.once("exit",(c,s)=>console.log("Baseline process ended",c,s));
 const discover=async()=>JSON.parse(await readFile(join(stateRoot,cfg.identifier,"discovery.json")));
 const first=await wait(discover);console.log("Baseline daemon connected");
 client=await connect(first);
 const session=await client.rpc("session.create",{provider:"claude",cwd:scratch});
 client.close();client=undefined;console.log("Saved baseline session");
 await wait(async()=>{if(await hash()!==targetHash)throw Error("Installed binary did not upgrade")});
 console.log("Signed replacement installed",await hash());
 const second=await wait(async()=>{const d=await discover();if(first.instanceId===d.instanceId)throw Error("Old daemon still connected");return d});
 client=await connect(second);const state=await client.rpc("session.subscribe",{sessionId:session.id});
 if(state.session.id!==session.id)throw Error("Session missing after upgrade");
 console.log("PASS: signed native update replaced installed binary, restarted desktop and daemon, preserved SQLite session");
 await client.rpc("daemon.shutdownForUpdate",{});
} finally {client?.close();ui?.kill();server.closeAllConnections();server.close();}
