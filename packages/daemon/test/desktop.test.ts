import { CliCommands } from "../src/cli/catalog.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { DesktopRequest, LayoutNode } from "@unimux/daemon-protocol";
import { createDesktopService } from "../src/services/desktop/service.js";

test("desktop routing discovers live hosts and opens on exactly one owner", async () => {
  const service = createDesktopService(new CliCommands(() => ({})));
  const caller = service.connect(() => {}).handlers;
  async function call(method: keyof typeof caller, params: unknown) { return caller[method](params); }
  const commands: DesktopRequest["command"][] = [];
  const open = new Set<string>();
  function mount(workspace: string) {
    open.add(workspace);
    let group = "1";
    let pause = false;
    const host = service.connect(frame => {
      const { id, command } = JSON.parse(frame).params as DesktopRequest;
      if (pause) return;
      commands.push(command);
      const pane = workspace + "/" + group;
      const layout: LayoutNode = { pane, tabs: [{ id: "tab-" + workspace, title: "Agent", caller: command.kind === "inspect" && command.sessionId === "session" }] };
      const result = command.kind === "inspect"
        ? { openWorkspaceIds: command.catalog ? [...open] : undefined, workspaces: [{ id: workspace, name: workspace, window: workspace, layout }] }
        : { opened: { workspace, window: workspace, pane, tab: "new-tab" } };
      host.handlers["desktop.reply"]({ id, result });
    });
    host.handlers["desktop.host"]({ enabled: true });
    return { move: () => { group = "2"; }, close: () => { open.delete(workspace); host.close(); }, pause: () => { pause = true; } };
  }
  const params = { sessionId: "session", placement: "right", launch: { kind: "source", options: { cwd: "/repo", title: "Changes" } } };
  await assert.rejects(call("desktop.open", params), /desktop app first/);
  const a = mount("a");
  a.move();
  assert.deepEqual(await call("desktop.open", params), { workspace: "a", window: "a", pane: "a/2", tab: "new-tab" });
  assert.deepEqual(commands.at(-1), { kind: "open", workspace: "a", pane: "a/2", placement: "right", launch: params.launch,
    caller: { sessionId: "session", tab: "tab-a" } });

  const b = mount("b");
  await assert.rejects(call("desktop.open", params), /explicit --pane/);
  assert.deepEqual(await call("desktop.open", { ...params, sessionId: undefined, pane: "b/1" }),
    { workspace: "b", window: "b", pane: "b/1", tab: "new-tab" });
  await assert.rejects(call("desktop.open", { ...params, pane: "a/1" }), /pane is not open/);
  open.add("connecting");
  await assert.rejects(call("desktop.open", params), /not connected/);
  open.delete("connecting");
  a.pause();
  const reading = call("desktop.tree", { all: true });
  a.close();
  await assert.rejects(reading, /disconnected/);
  assert.equal((await call("desktop.identify", { sessionId: "session" }) as unknown[]).length, 1);
  b.close();
});

test("remote desktops cannot supply a local catalog or satisfy a missing local window", async () => {
  const service = createDesktopService(new CliCommands(() => ({})));
  const peer = service.connect(frame => {
    const { id, command } = JSON.parse(frame).params as DesktopRequest;
    assert.ok(command.kind === "inspect" && !command.catalog);
    peer.observer["desktop.reply"]({ id, result: {
      workspaces: [{ id: "other", name: "Peer view", window: "peer", layout: {
        pane: "other/1", tabs: [{ id: "tab", title: "Peer agent", caller: true }],
      } }],
    } });
  }, id => id === "same");
  peer.observer["desktop.host"]({ enabled: true });
  let connected = true;
  const local = service.connect(frame => {
    const { id, command } = JSON.parse(frame).params as DesktopRequest;
    assert.ok(command.kind === "inspect" && command.catalog === "open");
    local.handlers["desktop.reply"]({ id, result: { openWorkspaceIds: connected ? ["local"] : ["local", "other"],
      workspaces: [{ id: "local", name: "Local", window: "local", layout: null }] } });
  });
  local.handlers["desktop.host"]({ enabled: true });
  const command = service.connect(() => {}).handlers["desktop.identify"];
  const identify = async (sessionId: string) => command({ sessionId });
  assert.deepEqual(await identify("same"), [{ workspace: "other", pane: "other/1", window: "peer", tab: "tab" }]);
  assert.deepEqual(await identify("elsewhere"), []);
  connected = false;
  await assert.rejects(identify("same"), /not connected/);
  peer.close();
  local.close();
});
