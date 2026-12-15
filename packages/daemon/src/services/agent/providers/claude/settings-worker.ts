import { parentPort, workerData } from "node:worker_threads";
import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";

parentPort!.postMessage(await resolveSettings({ cwd: workerData }));
