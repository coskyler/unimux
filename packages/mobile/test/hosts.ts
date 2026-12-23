import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test as base, expect } from "@playwright/test";
import { PROTOCOL_VERSION } from "@unimux/daemon-protocol";
import { machine } from "../../ui/test/fixtures/hosts";
import type { NetworkView } from "../src/native";
import { testNode } from "./setup";

type Host = Awaited<ReturnType<typeof machine>>;

export const test = base.extend<{ hosts: {
  laptop: Host;
  studio: Host;
  feedback: string[];
  refreshes(): number;
  control?: string;
  read(action?: string): Promise<NetworkView>;
  stall(): Promise<void>;
} }>({
  hosts: async ({ page }, use) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "unimux-mobile-")));
    await using resources = new AsyncDisposableStack();
    resources.defer(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const native = !!process.env.UNIMUX_SIMULATOR_APP;
    const feedback: string[] = [];
    let refreshCount = 0;
    const refreshes = () => refreshCount;
    const share = async (name: string, port: number) => {
      const host = await machine(root, name);
      resources.defer(() => host.close());
      await host.rpc("hosts.update", { enabled: true }, [{
        id: "phone", userId: "10", name: "phone", online: true, addresses: ["127.0.0.1"], port,
      }]);
      await host.rpc("hosts.update", { sharing: true });
      return host;
    };
    // The native suite puts both builds on one tailnet. The WebKit suite switches
    // between two hosts of the same build.
    const dev = 46898;
    const studioPort = native ? 46897 : dev;
    const laptop = await share("Laptop", dev);
    const studio = await share("Studio", studioPort);
    const config = { version: PROTOCOL_VERSION, native, hosts: {
      laptop: { daemonPort: laptop.device.port, tailnetPort: dev },
      studio: { daemonPort: studio.device.port, tailnetPort: studioPort },
    } };
    const child = spawn(testNode, ["-test.run=^TestBrowserTailnet$"], {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, UNIMUX_BROWSER_TAILNET: JSON.stringify(config) },
    });
    const exited = once(child, "exit");
    resources.defer(async () => {
      child.stdin.end();
      expect((await exited)[0]).toBe(0);
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function command(action: string) {
      child.stdin.write(action + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("Test network exited");
      return JSON.parse(line.value);
    }
    const read = (action = "status"): Promise<NetworkView> => command(action);
    const stall = async () => { await command("stall"); };
    if (config.native) {
      const line = await lines.next();
      if (line.done) throw new Error("Missing test coordinator");
      const control = JSON.parse(line.value);
      expect(control).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      await use({ laptop, studio, read, stall, control, feedback, refreshes });
      return;
    }
    await expect.poll(async () => (await read("refresh")).peers.length, { timeout: 20_000 }).toBe(2);
    await page.exposeFunction("native", async (name: string, args: { action: string; version: number; prepare?: boolean }) => {
      if (name === "refresh_feedback") {
        feedback.push(args.prepare ? "prepare" : "impact");
        return;
      }
      expect(name).toBe("network");
      expect(args.version).toBe(PROTOCOL_VERSION);
      if (args.action === "refresh") refreshCount++;
      return read(args.action);
    });
    await page.addInitScript(() => {
      Object.assign(window, { __TAURI__: { core: { invoke: Reflect.get(window, "native") } } });
      localStorage.setItem("unimux.mobile.tailscale", "on");
    });
    await use({ laptop, studio, read, stall, feedback, refreshes });
  },
});
