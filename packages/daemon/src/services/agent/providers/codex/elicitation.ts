import type { ApprovalScope, FormField, FormValue, Interaction, InteractionResponse } from "@unimux/daemon-protocol";
import { mcpInteraction, mcpResponse } from "../elicitation.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const CONSENT_FIELDS = new Set(["approval", "persist", "permission"]);
const ONCE = new Set(["once", "accept", "approve", "allow", "accept_once", "approve_once", "allow_once"]);
function persistence(value: unknown): ApprovalScope | undefined {
  if (typeof value !== "string") return;
  const normalized = value.toLowerCase();
  if (["session", "acceptforsession", "allow_for_session"].includes(normalized)) return "session";
  if (["always", "acceptalways", "allow_always", "persistent"].includes(normalized)) return "always";
}
function isConsentField(field: FormField, offered: ReadonlySet<ApprovalScope>): boolean {
  const id = field.id.toLowerCase();
  if (field.type === "boolean") return ["always", "persist", "persistent"].includes(id) &&
    (offered.has("always") || /^always (allow|approve|accept|authorize)\b/i.test(field.label));
  return field.type === "string" && (CONSENT_FIELDS.has(id) || (id === "scope" && offered.size > 0)) && !!field.options?.length &&
    field.options.some(value => !!persistence(value)) && field.options.every(value => !!persistence(value) || ONCE.has(value.toLowerCase()));
}
function scopeFor(field: FormField, value: FormValue | undefined): ApprovalScope | undefined {
  return field.type === "boolean" ? value === true ? "always" : undefined : persistence(value);
}

/** Preserve the native consent field and its metadata as one explicit decision.
 *  Unlike a second independent scope picker, the response cannot select two conflicting scopes. */
export function codexElicitation(params: Record<string, unknown> | undefined): {
  interaction: Interaction;
  respond(answer: InteractionResponse): Omit<ReturnType<typeof mcpResponse>, "content"> & { content: Record<string, FormValue> | null; _meta: { persist: ApprovalScope } | null };
} | undefined {
  const interaction = mcpInteraction(params);
  if (!interaction) return;
  let consent: FormField | undefined;
  if (interaction.kind === "form") {
    const metadata = record(params?._meta);
    const offered = Array.isArray(metadata?.persist) ? metadata.persist : [metadata?.persist];
    const scopes = new Set<ApprovalScope>();
    for (const value of offered) if (value === "session" || value === "always") scopes.add(value);
    if (metadata?.allowPersistentApproval === true) scopes.add("always");
    const candidates = interaction.fields.filter(field => isConsentField(field, scopes));
    if (candidates.length === 1) {
      consent = candidates[0]!;
      // A provider-suggested persistent default is not an explicit human choice.
      if (scopeFor(consent, consent.default)) delete consent.default;
    } else if (!candidates.length && scopes.size) interaction.approvalScopes = [...scopes];
  }
  return {
    interaction,
    respond(answer) {
      const response = mcpResponse(answer);
      const scope = "form" in answer && interaction.kind === "form" ?
        consent ? scopeFor(consent, answer.form[consent.id]) :
        answer.scope && interaction.approvalScopes?.includes(answer.scope) ? answer.scope : undefined : undefined;
      return { ...response, content: response.content ?? null, _meta: scope ? { persist: scope } : null };
    },
  };
}
