import { validFormValue, type FormField, type FormValue, type Interaction, type InteractionResponse } from "@unimux/agent-protocol";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function onlyKeys(schema: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(schema).every(key => keys.includes(key));
}
const ANNOTATIONS = ["title", "description", "default", "$schema", "examples", "$comment"];
const CHOICES = ["enum", "enumNames", "oneOf", "anyOf", "const"];

function choices(schema: Record<string, unknown>): Pick<FormField, "options" | "optionLabels"> | undefined {
  const forms = ["enum", "oneOf", "anyOf", "const"].filter(key => schema[key] !== undefined);
  if (forms.length > 1 || (schema.enumNames != null && forms[0] !== "enum")) return;
  let options: string[] | undefined, labels: string[] | undefined;
  if (forms[0] === "enum") {
    if (!Array.isArray(schema.enum) || !schema.enum.every(value => typeof value === "string")) return;
    options = schema.enum;
    if (schema.enumNames != null) {
      if (!Array.isArray(schema.enumNames) || schema.enumNames.length !== options.length || !schema.enumNames.every(name => typeof name === "string")) return;
      labels = schema.enumNames;
    }
  } else if (forms[0] === "const") {
    if (typeof schema.const !== "string") return;
    options = [schema.const];
  } else if (forms.length) {
    const variants = schema[forms[0]!];
    if (!Array.isArray(variants) || !variants.every(value => {
      const row = object(value);
      return row && typeof row.const === "string" && onlyKeys(row, ["const", "title", "description"]);
    })) return;
    const rows = variants.map(value => object(value)!);
    options = rows.map(row => row.const as string);
    labels = rows.map(row => string(row.title) ?? row.const as string);
  }
  if (!options) return {};
  if (!options.length || options.some(option => option.length > 4096) || new Set(options).size !== options.length) return;
  return { options, ...(labels && { optionLabels: Object.fromEntries(options.map((value, index) => [value, labels[index]!])) }) };
}

function fieldFrom(id: string, raw: unknown, required: boolean): FormField | undefined {
  const schema = object(raw);
  if (!schema || !id || id.length > 128 || ["__proto__", "constructor", "prototype"].includes(id)) return;
  const type = schema.type === "array" ? "strings" : schema.type;
  if (type !== "string" && type !== "integer" && type !== "number" && type !== "boolean" && type !== "strings") return;
  const field: FormField = { id, type, label: string(schema.title) ?? id, description: string(schema.description), required };
  const keys = ["type", ...ANNOTATIONS];
  if (type === "string") {
    keys.push(...CHOICES, "minLength", "maxLength", "format");
    const offered = choices(schema);
    if (!offered) return;
    Object.assign(field, offered);
    const format = schema.format;
    if (format !== undefined && format !== "email" && format !== "uri" && format !== "date" && format !== "date-time") return;
    if (format) field.format = format;
  } else if (type === "strings") {
    keys.push("items", "minItems", "maxItems", "uniqueItems");
    const item = object(schema.items);
    if (!item || !onlyKeys(item, ["type", ...CHOICES, ...ANNOTATIONS]) || (item.type !== undefined && item.type !== "string")) return;
    const offered = choices(item);
    if (!offered || (!offered.options && item.type !== "string")) return;
    if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== "boolean") return;
    Object.assign(field, offered);
    field.uniqueItems = typeof schema.uniqueItems === "boolean" ? schema.uniqueItems : !!offered.options;
  } else if (type === "integer" || type === "number") keys.push("minimum", "maximum");
  // Never silently reduce an unsupported constraint to a less restrictive form.
  if (!onlyKeys(schema, keys)) return;
  for (const [native, local] of [["minimum", "min"], ["maximum", "max"], ["minLength", "minLength"], ["maxLength", "maxLength"], ["minItems", "minItems"], ["maxItems", "maxItems"]] as const) {
    const value = schema[native];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || (local !== "min" && local !== "max" && (!Number.isInteger(value) || value < 0))) return;
    field[local] = value;
  }
  if ((field.min ?? -Infinity) > (field.max ?? Infinity) || (field.minLength ?? 0) > Math.min(field.maxLength ?? Infinity, 4096) ||
      (field.minItems ?? 0) > Math.min(field.maxItems ?? Infinity, 32, field.options?.length ?? Infinity)) return;
  if (schema.default !== undefined && validFormValue(field, schema.default)) field.default = schema.default;
  return field;
}

/** Shared standard MCP schema translation. Provider-specific response semantics stay in adapters. */
export function mcpInteraction(params: Record<string, unknown> | undefined): Interaction | undefined {
  if (!params || typeof params.serverName !== "string" || typeof params.message !== "string") return;
  const title = string(params.title) ?? `MCP: ${params.serverName}`;
  const description = params.message;
  if (params.mode === "url") {
    try {
      const url = new URL(String(params.url));
      if (url.protocol !== "https:" || url.username || url.password) return;
      return { kind: "link", title, description, url: url.href };
    } catch { return; }
  }
  const standard = params.mode === "form";
  if (!standard && params.mode !== "openai/form" && params.mode !== "openaiForm") return;
  const schema = object(params.requestedSchema);
  if (!schema || !onlyKeys(schema, ["type", "properties", "required", "additionalProperties", ...ANNOTATIONS]) ||
      (schema.type !== "object" && (standard || schema.type !== undefined)) ||
      (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean")) return;
  const properties = object(schema.properties ?? (standard ? undefined : {}));
  if (!properties || Object.keys(properties).length > 32 || (schema.required !== undefined && !Array.isArray(schema.required))) return;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some(id => typeof id !== "string" || !Object.hasOwn(properties, id))) return;
  const fields: FormField[] = [];
  for (const [id, raw] of Object.entries(properties)) {
    const field = fieldFrom(id, raw, required.includes(id));
    if (!field) return;
    fields.push(field);
  }
  return { kind: "form", title, description, fields };
}

export function mcpResponse(response: InteractionResponse): { action: "accept" | "decline" | "cancel"; content?: Record<string, FormValue> } {
  if ("form" in response) return { action: "accept", content: response.form };
  if ("choice" in response && (response.choice === "accept" || response.choice === "decline")) return { action: response.choice };
  return { action: "cancel" };
}
