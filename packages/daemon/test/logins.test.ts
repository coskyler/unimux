import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LoginStatus, SessionSnapshot, SessionSummary } from "@unimux/daemon-protocol";
import type { LoginContext, ProviderDefinition } from "../src/services/agent/providers/types.js";
import { startDaemon } from "../src/daemon.js";
import { connect } from "./client.js";

test("login ownership survives simultaneous sessions, renames, disabled providers, restart and retirement", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-logins-"));
  const contexts = new Map<string, LoginContext>();
  const sent = new Map<string, string>();
  const gate = Promise.withResolvers<void>();
  const definition: ProviderDefinition = {
    id: "studio", name: "Studio",
    createLogin(context) {
      const {loginId} = context;
      contexts.set(loginId, context);
      return {
        id: "studio", name: "Studio",
        async probe() { return { available: true }; },
        async auth() { context.verify(loginId + "@example.test"); return {status:"signed_in"}; },
        async details() { return { models: [{ id:"same", name:loginId, options:[] }] }; },
        async open() {
          return {
            closed: false,
            async run(prompt) {
              sent.set(prompt, loginId);
              await gate.promise;
              return {outcome:"completed"};
            },
            async close() {}, async interrupt() {},
          };
        },
      };
    },
  };
  const open = () => startDaemon({dataDir, port:0}, [definition]);
  let daemon = await open();
  let client = await connect(daemon.discovery);
  t.after(async () => {
    gate.resolve();
    client.close();
    await daemon.close();
    await rm(dataDir, {recursive:true,force:true});
  });
  const list = () => client.rpc<LoginStatus[]>("logins.list");
  const add = (name: string) => client.rpc<string>("logins.create", {providerId:"studio", name});
  const [a,b] = await Promise.all([add("One"),add("Two")]);
  assert.equal((await list()).length, 3);
  assert.equal(contexts.get("studio")!.directory, undefined);
  assert.notEqual(contexts.get(a)!.directory, contexts.get(b)!.directory);
  const create = (loginId:string, sessionId:string) => client.rpc<SessionSummary>("session.create", {loginId,sessionId,cwd:dataDir,model:"same"});
  await Promise.all([a,b].map(async loginId => {
    await client.rpc("login.auth", {loginId,action:"status"});
    const result = await client.rpc<{models:{name:string}[]}>("login.details",{loginId,cwd:dataDir});
    assert.equal(result.models[0]?.name, loginId);
    const {id} = await create(loginId,loginId);
    await client.rpc("session.subscribe", {sessionId:id});
    await client.rpc("session.send",{sessionId:id,clientMessageId:"send",text:id});
  }));
  await assert.rejects(create(a,b), /another/);
  await assert.rejects(client.rpc("logins.remove",{loginId:a}), /work/);
  await assert.rejects(client.rpc("login.auth",{loginId:a, action:"start"}), /work/);
  await assert.rejects(client.rpc("logins.signOut",{loginId:b}), /work/);
  gate.resolve();
  for (const loginId of [a,b]) {
    await client.event(e => e.sessionId === loginId && e.type === "session.status" && e.outcome === "completed");
    assert.equal(sent.get(loginId), loginId);
  }
  await client.rpc("logins.update",{loginId:a,name:"Personal",icon:"home",enabled:false});
  await client.rpc("providers.update",{providerId:"studio",enabled:false});
  await assert.rejects(create(b,"new"), /disabled/);
  client.close();
  await daemon.close();
  daemon = await open();
  client = await connect(daemon.discovery);
  assert.ok((await list()).every(login => !login.providerEnabled));
  await client.rpc("providers.update",{providerId:"studio",enabled:true});
  const login = (await list()).find(l => l.id === a)!;
  assert.equal(login.name,"Personal");
  assert.equal(login.icon,"home");
  assert.equal(login.account,a+"@example.test");
  assert.throws(() => contexts.get(a)!.verify("someone-else"), /Account changed/);
  contexts.get(a)!.verify(login.account, "studio-one");
  assert.throws(() => contexts.get(a)!.verify(login.account, "studio-two"), /Account changed/);
  assert.throws(() => contexts.get(a)!.verify(login.account), /Account changed/);
  await assert.rejects(create(a,"new"), /disabled/);
  assert.equal((await create(b,"new")).loginId,b);
  await client.rpc("logins.remove",{loginId:a});
  await assert.rejects(client.rpc("session.send",{sessionId:a,clientMessageId:"again",text:"Hello"}), /no longer/);
  assert.equal((await client.rpc<SessionSnapshot>("session.subscribe",{sessionId:a})).session.loginId,a);
  assert.equal((await list()).find(l => l.id === a)?.retired,true);
  await assert.rejects(client.rpc("logins.remove",{loginId:"studio"}), /Default/);
});

test("managed environments replace inherited account selection regardless of key casing", async () => {
  const { loginEnvironment } = await import("../src/services/agent/providers/environment.js");
  const inherited = {Path:"system", Claude_Config_dir:"other", CLAUDECODE:"1", CodeX_home:"unrelated",
    Anthropic_Api_Key:"unused", OPENAI_BASE_URL:"fixture", CLAUDE_SECURESTORAGE_CONFIG_DIR:"wrong"};
  const managed = {directory:"isolated",loginId:"work",verify(){}};
  assert.deepEqual(loginEnvironment(managed,{CODEX_HOME:"isolated"},inherited), {Path:"system",CODEX_HOME:"isolated"});
  assert.deepEqual(loginEnvironment({...managed,directory:undefined},{},inherited),inherited);
});
