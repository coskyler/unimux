export function clientId() { return crypto.getRandomValues(new Uint32Array(4)).join("-"); }
