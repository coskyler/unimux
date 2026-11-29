import type { ProviderAuthAction, ProviderAuthState } from "@unimux/agent-protocol";
import { useEffect, useRef, useState } from "react";
import { errorText, type AgentClient } from "../../agentClient/client";

export function useProviderAuth(client: AgentClient, provider: string | undefined, ready: boolean, failedTurn?: string) {
  const [flow, setFlow] = useState<{ provider: string; target: string; state: ProviderAuthState }>();
  const revision = useRef(0);
  const current = flow?.provider === provider && (flow?.target === "composer" || flow?.target === failedTurn) ? flow : undefined;

  useEffect(() => {
    const target = current?.target ?? failedTurn;
    if (!ready || !provider || !target) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signingIn = current?.state.status === "signing_in";
    const refresh = async () => {
      const started = revision.current;
      try {
        const state = await client.request("provider.auth", { provider, action: "status" });
        if (active && started === revision.current) {
          setFlow({ provider, target, state });
          if (state.status !== "signing_in") return;
        }
      } catch {
        // Reconnect can replace the transport while Claude is waiting on the browser.
      }
      if (active && signingIn) timer = setTimeout(refresh, 1000);
    };
    if (signingIn) timer = setTimeout(refresh, 1000);
    else if (!current) void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [client, current?.target, current?.state.status, failedTurn, provider, ready]);

  function show(target: string, state: ProviderAuthState) {
    if (!provider) return;
    revision.current++;
    setFlow({ provider, target, state });
  }

  async function act(input: ProviderAuthAction, target: string) {
    if (!provider || !ready) return;
    const started = ++revision.current;
    if (input.action === "start") setFlow({ provider, target, state: { status: "signing_in" } });
    try {
      const state = await client.request("provider.auth", { provider, ...input });
      if (started === revision.current) setFlow({ provider, target, state });
    } catch (failure) {
      if (input.action === "code") throw failure;
      if (started === revision.current) setFlow({ provider, target, state: { status: "failed", message: errorText(failure) } });
    }
  }

  function clear() {
    revision.current++;
    setFlow(undefined);
  }

  return { current, show, act, clear };
}
