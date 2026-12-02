import type { FormField, FormValue } from "./events.js";

export function validFormValue(field: FormField, value: unknown): value is FormValue {
  if (field.type === "boolean") return typeof value === "boolean";
  if (field.type === "number" || field.type === "integer") return typeof value === "number" && Number.isFinite(value) &&
    (field.type !== "integer" || Number.isInteger(value)) && (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max);
  if (field.type === "strings") return Array.isArray(value) && value.length <= 32 && value.every(item => typeof item === "string" && item.length <= 4096 && (!field.options || field.options.includes(item))) &&
    (field.minItems === undefined || value.length >= field.minItems) && (field.maxItems === undefined || value.length <= field.maxItems) &&
    (!field.uniqueItems || new Set(value).size === value.length);
  if (typeof value !== "string" || value.length > 4096 || (field.options && !field.options.includes(value)) ||
    (field.minLength !== undefined && Array.from(value).length < field.minLength) ||
    (field.maxLength !== undefined && Array.from(value).length > field.maxLength)) return false;
  if (field.format === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (field.format === "uri") { try { return !!new URL(value).protocol; } catch { return false; } }
  if (field.format === "date") return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (field.format === "date-time") return /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
  return true;
}

export function validForm(fields: readonly FormField[], values: Record<string, FormValue>): boolean {
  return Object.keys(values).every(id => fields.some(field => field.id === id)) &&
    fields.every(field => Object.hasOwn(values, field.id) ? validFormValue(field, values[field.id]) : !field.required);
}
