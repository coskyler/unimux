import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, rm, symlink, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { applyConversationEvent } from "@unimux/daemon-protocol";
import type { Attachment, ConversationItem, SessionEvent, SessionSnapshot, SessionSummary } from "@unimux/daemon-protocol";
import { SessionStore } from "../src/services/agent/sessions/store.js";
import { startDaemon } from "../src/daemon.js";
import type { Provider } from "../src/services/agent/providers/types.js";
import { connect } from "./client.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII=","base64");
const chunkSize = 128 * 1024;

test("a complete activity update replaces a deferred live preview", t => {
  const store = new SessionStore(":memory:");
  t.after(() => store.close());
  const event = {type: "tool.updated", itemId: "cmd", name: "command", sessionId: "session",
    turnId: "turn", at: new Date().toISOString()} as const;
  const large: SessionEvent = {...event, sequence: 1, status: "running", output: "x".repeat(32000)};
  const small: SessionEvent = {...event, sequence: 2, status: "completed", output: "done"};
  store.stage(large);
  const preview = applyConversationEvent(undefined, store.wireEvent(large));
  assert.ok(preview?.deferred);
  store.stage(small);
  const complete = applyConversationEvent(preview, store.wireEvent(small));
  assert.deepEqual(complete, store.item("session", preview.id));
});

test("uploads and native media are durable while local paths serve live file bytes", async t => {
  const dir = await mkdtemp(join(tmpdir(),"unimux-media-"));
  const cwd = join(dir,"workspace");
  await mkdir(cwd);
  await writeFile(join(cwd,"local image.png"),png);
  await writeFile(join(dir,"outside.png"),png);
  await writeFile(join(cwd, "drawing.jpg"), png);
  await writeFile(join(cwd, "mystery"), Buffer.from([1, 2, 3]));
  await writeFile(join(cwd, "blank"), "");
  await writeFile(join(cwd, "page.html"), "<h1>Hello</h1>");
  if (process.platform !== "win32") await symlink(join(dir,"outside.png"),join(cwd,"outside-link.png"));
  const fileUrl = pathToFileURL(join(cwd, "local image.png")).href;
  const clip = join(cwd,"clip.mp4");
  const clipSize = 24 * 1024 * 1024;
  const handle = await open(clip,"w");
  try {
    await handle.write(Buffer.from("0000ftypisom0000"));
    await handle.write(Buffer.from("payload"),0,7,clipSize-7);
  } finally {await handle.close();}
  let delivered = "";
  const provider: Provider = {
    id:"fixture",name:"Fixture",capabilities:{attachments:{nativeMimeTypes:["image/png","video/mp4"]}},
    probe:async()=>({available:true}),open:async()=>({
      closed:false,interrupt:async()=>{},close:async()=>{},
      run:async(text,turn)=>{
        delivered = text;
        for (let i=0;i<12;i++) turn.update({type:"media.output",itemId:"native"+i,name:"Generated "+i+".png",source:{mimeType:"image/png",data:png.toString("base64")}});
        turn.update({type:"media.output",itemId:"video",name:"Native clip.mp4",source:{path:clip}});
        turn.update({type:"message.completed",itemId:"reply",text:
          "![Local one](local%20image.png)\n\n![Local two][img]\n\n[img]: local%20image.png\n\n[Clip](clip.mp4)\n\n"+
          "![Outside](../outside.png)\n\n"+(process.platform !== "win32" ? "![Symlink](outside-link.png)\n\n" : "")+
          `[Original](${fileUrl})\n\n[Hosted](file://example.test/share.png)\n\n[Network](//example.test/share.png)\n\n`+
          "[Raw](drawing.jpg) [Unknown](mystery) [Empty](blank) [HTML](page.html)\n\n"+
          "[unused]: unused.png\n\n```md\n![Not media](ignored.png)\n```"});
        return {outcome:"completed"};
      }
    })
  };
  const start = ()=>startDaemon({dataDir:join(dir,"data"),port:0},[provider]);
  let daemon=await start();
  t.after(async()=>{await daemon.close();await rm(dir,{recursive:true,force:true});});
  let client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{provider:"fixture",cwd});
  const {id:other}=await client.rpc<SessionSummary>("session.create",{provider:"fixture",cwd});
  await client.rpc("session.subscribe",{sessionId});
  const staged=await client.rpc<Attachment>("attachment.stage",{path:clip});
  assert.equal(staged.size,clipSize);
  assert.ok(staged.draftKey);
  const {url:draftUrl}=await client.rpc<{url:string}>("attachment.url",{file:staged});
  const tail=await fetch(draftUrl,{headers:{Range:"bytes=-7"}});
  assert.equal(tail.status,206);
  assert.equal(tail.headers.get("content-range"),`bytes ${clipSize-7}-${clipSize-1}/${clipSize}`);
  assert.equal(await tail.text(),"payload");
  const download = await fetch(draftUrl + "?download", {headers:{Range:"bytes=-7"}});
  assert.match(download.headers.get("content-disposition")!, /^attachment;/);
  assert.equal(await download.text(), "payload");
  assert.equal((await fetch(draftUrl + "0?download")).status, 404);
  assert.equal((await fetch(draftUrl,{headers:{Range:`bytes=${clipSize}-`}})).status,416);
  assert.equal((await fetch(draftUrl.slice(0,-1)+(draftUrl.endsWith("a")?"b":"a"))).status,404);
  const {draftKey:_,...withoutProof}=staged;
  await assert.rejects(client.rpc("attachment.url",{file:withoutProof}),/unavailable/);
  await assert.rejects(client.rpc("session.send",{sessionId:other,clientMessageId:"denied",text:"no",attachments:[withoutProof]}),/unavailable/);
  let uploaded:Attachment|null=null;
  for (let offset=0;offset<clipSize;offset+=chunkSize) {
    const bytes=Buffer.alloc(Math.min(chunkSize,clipSize-offset));
    if (offset===0) Buffer.from("0000ftypisom0000").copy(bytes);
    if (offset+bytes.length===clipSize) Buffer.from("payload").copy(bytes,bytes.length-7);
    uploaded=await client.rpc<Attachment|null>("attachment.upload",{uploadId:"large-video",name:"長".repeat(80) + ".mp4",mimeType:"video/mp4",size:clipSize,offset,data:bytes.toString("base64")});
  }
  assert.equal(uploaded?.id,staged.id);
  const { url: unicodeUrl } = await client.rpc<{url:string}>("attachment.url", {file: uploaded});
  assert.equal(await (await fetch(unicodeUrl, {headers:{Range:"bytes=-7"}})).text(), "payload");
  const prompt="large prompt "+"🟢".repeat(300000);
  await client.rpc("session.send",{sessionId,clientMessageId:"media",text:prompt,attachments:[staged]});
  await client.event(e=>e.type==="session.status" && e.outcome==="completed");
  assert.equal(delivered,prompt);
  await daemon.close();
  daemon=await start();
  client=await connect(daemon.discovery);
  const snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  const native=snapshot.timeline.filter(e=>e.type==="tool.updated" && e.category==="media");
  assert.equal(native.length,13);
  assert.ok(native.every(e=>e.type==="tool.updated" && e.status==="completed" && e.attachments?.length===1));
  const message=snapshot.timeline.find(e=>e.type==="message.assistant");
  assert.ok(message?.type==="message.assistant");
  assert.equal(message.attachments, undefined);
  assert.equal("media" in message, false);
  const reference = async (source: string) => (await client.rpc<{url:string}>("session.file.url", {
    sessionId, source,
  })).url;
  assert.deepEqual(Buffer.from(await (await fetch(await reference("local%20image.png"))).arrayBuffer()), png);
  if (process.platform !== "win32") assert.equal((await fetch(await reference("outside-link.png"))).status, 200);
  const preview = await client.rpc<{url:string; mimeType:string}>("session.file.url", {
    sessionId, source:"drawing.jpg",
  });
  assert.equal(preview.mimeType, "image/png");
  const image = await fetch(preview.url);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.match(image.headers.get("content-disposition")!, /^inline;/);
  const savedImage = await fetch(preview.url + "?download");
  assert.equal(savedImage.headers.get("content-disposition"), "attachment; filename=drawing.jpg");
  assert.deepEqual(Buffer.from(await savedImage.arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const unknown = await fetch(await reference("mystery"));
  assert.equal(unknown.headers.get("content-type"), "application/octet-stream");
  assert.equal(unknown.headers.get("content-disposition"), "attachment; filename=mystery");
  assert.deepEqual(Buffer.from(await unknown.arrayBuffer()), Buffer.from([1, 2, 3]));
  const html = await fetch(await reference("page.html"));
  assert.match(html.headers.get("content-disposition")!, /^attachment;/);
  const empty = await reference("blank");
  const emptyFile = await fetch(empty);
  assert.equal(emptyFile.status, 200);
  assert.equal(await emptyFile.text(), "");
  assert.equal((await fetch(empty, { headers:{ Range:"bytes=0-" } })).status, 416);
  const outsideUrl = await reference("../outside.png");
  assert.equal((await fetch(outsideUrl)).headers.get("cache-control"), "no-store");
  await writeFile(join(dir,"outside.png"), Buffer.concat([png, Buffer.from("new bytes")]));
  const replaced = await fetch(outsideUrl, {headers:{Range:"bytes=-9"}});
  assert.equal(replaced.status, 206);
  assert.equal(await replaced.text(), "new bytes");
  await writeFile(join(dir,"outside.png"), "This is no longer an image.");
  assert.equal(await (await fetch(outsideUrl)).text(), "This is no longer an image.");
  await rm(join(dir,"outside.png"));
  assert.equal((await fetch(outsideUrl)).status, 404);
  assert.equal(await (await fetch(await reference("clip.mp4"),{headers:{Range:"bytes=-7"}})).text(),"payload");
  assert.deepEqual(Buffer.from(await (await fetch(await reference(fileUrl))).arrayBuffer()), png);
  for (const source of ["file://example.test/share.png", "//example.test/share.png"]) {
    await assert.rejects(reference(source), /Invalid local file path/);
  }
  await assert.rejects(reference("missing.png"), /File unavailable/);
  await writeFile(join(cwd, "unmentioned.png"), png);
  assert.deepEqual(Buffer.from(await (await fetch(await reference("unmentioned.png"))).arrayBuffer()), png);
  const user=snapshot.timeline.find(e=>e.type==="message.user");
  assert.ok(user?.type==="message.user" && user.deferred && !user.attachments?.[0]?.draftKey);
  const parts:Buffer[]=[];
  let offset=0,size=0;
  do {
    const page=await client.rpc<{data:string;size:number}>("session.item.read",{sessionId,itemId:user.id,revision:user.revision,offset});
    const bytes=Buffer.from(page.data,"base64"); parts.push(bytes);offset+=bytes.length;size=page.size;
  } while(offset<size);
  assert.equal(JSON.parse(Buffer.concat(parts).toString("utf8")).text,prompt);
  const {url}=await client.rpc<{url:string}>("attachment.url",{sessionId,file:withoutProof});
  assert.equal(await (await fetch(url,{headers:{Range:"bytes=-7"}})).text(),"payload");
  await assert.rejects(client.rpc("attachment.url",{sessionId:other,file:withoutProof}),/unavailable/);
  const stalled = await new Promise<IncomingMessage>((resolve, reject) => get(url, resolve).on("error", reject));
  assert.equal(stalled.statusCode, 200);
  let shutdownTimedOut = false;
  const timeout = setTimeout(() => { shutdownTimedOut = true; stalled.destroy(); }, 1500);
  try { await daemon.close(); }
  finally { clearTimeout(timeout); stalled.destroy(); }
  assert.equal(shutdownTimedOut, false, "daemon shutdown waited for the stalled download");
});

test("queued follow-ups have no total count cap and keep attachment drafts when returned to the composer",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"unimux-queue-many-"));
  const path=join(dir,"photo.png");await writeFile(path,png);
  const provider:Provider={id:"fixture",name:"Fixture",capabilities:{attachments:{nativeMimeTypes:["image/png"]}},probe:async()=>({available:true}),open:async()=>({
    closed:false,interrupt:async()=>{},close:async()=>{},run:async(_text,turn)=>{
      await turn.request({kind:"approval",title:"Confirm",choices:[{id:"allow",label:"Approve",effect:"allow",scope:"once"}]});
      return {outcome:"interrupted"};
    }
  })};
  const daemon=await startDaemon({dataDir:join(dir,"data"),port:0},[provider]);
  t.after(async()=>{await daemon.close();await rm(dir,{recursive:true,force:true});});
  const client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{provider:"fixture",cwd:dir});
  await client.rpc("session.subscribe",{sessionId});
  await client.rpc("session.send",{sessionId,clientMessageId:"hold",text:"hold"});
  await client.event(e=>e.type==="request.opened");
  const file=await client.rpc<Attachment>("attachment.stage",{path});
  for(let i=0;i<30;i++) await client.rpc("session.send",{sessionId,clientMessageId:"q"+i,text:"queued "+i,delivery:"queue",attachments:[file]});
  const snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  assert.equal(snapshot.queued?.length,30);
  const item=snapshot.queued![29]!;
  await client.rpc("session.queue.withdraw",{sessionId,clientMessageId:item.clientMessageId,withdrawalId:"restore"});
  const restored=item.attachments![0]!;
  const {url}=await client.rpc<{url:string}>("attachment.url",{file:restored});
  assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()),png);
});

test("native cursor pagination reads every page and rejects incomplete inventories",async()=>{
  const {codexPages}=await import("../src/services/agent/providers/codex/pages.js");
  const rpc={
    request:async(_method:string,params:unknown)=>{
      const cursor=(params as {cursor:string|null}).cursor;
      const n=cursor===null?0:Number(cursor);
      return {data:[n],nextCursor:n===120?null:String(n+1)};
    }
  };
  const rows:number[]=[];
  for await(const page of codexPages<number>(rpc,"inventory",{}))rows.push(...page);
  assert.equal(rows.length,121);
  assert.equal(rows.at(-1),120);
  const looping={request:async()=>({data:[1],nextCursor:"loop"})};
  await assert.rejects(async()=>{for await(const _page of codexPages(looping,"inventory",{})){}},/repeated a cursor/);
  await assert.rejects(async()=>{for await(const _page of codexPages({request:async()=>({data:[]})},"inventory",{})){}},/incomplete inventory/);
});

test("history cursors page disk and staged items together in either direction", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-history-"));
  const store = new SessionStore(join(dir, "sessions.sqlite"));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const at = new Date().toISOString();
  const session: SessionSummary = { id:"s", provider:"fixture", cwd:dir, status:"idle", turnId:null, createdAt:at, updatedAt:at };
  store.create(session);
  const message = (sequence: number): SessionEvent => ({
    type:"message.user", sessionId:session.id, turnId:String(sequence), at, sequence, text:String(sequence),
  });
  store.record(session, [1, 2, 3, 4, 5].map(message), 5);
  store.stage(message(6));
  store.stage(message(7));
  const sequences = (page: ReturnType<typeof store.history>) => page.timeline.map(item => item.sequence);
  const latest = store.history(session.id, {limit:3});
  assert.deepEqual(sequences(latest), [5, 6, 7]);
  assert.equal(latest.historyBefore, 5);
  assert.deepEqual(sequences(store.history(session.id, {before:latest.historyBefore!, limit:3})), [2, 3, 4]);
  assert.deepEqual(sequences(store.history(session.id, {before:7, after:3, limit:3})), [4, 5, 6]);
  assert.deepEqual(sequences(store.history(session.id, {before:7, after:3, limit:2})), [4, 5]);
  assert.deepEqual(sequences(store.history(session.id, {before:7, after:6, limit:2})), []);
});
