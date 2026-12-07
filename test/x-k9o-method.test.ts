import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const HTTP = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const FORBIDDEN = new Set(["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"]);
const SHAPE = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

// Minimal line-based reader: the spec's path keys sit at two spaces, methods at four,
// and an operation's own keys at six.
function operations(): Array<{ route: string; op: string; method: string | null }> {
  const lines = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8").split("\n");
  const out: Array<{ route: string; op: string; method: string | null }> = [];
  let inPaths = false;
  let route = "";
  let cur: { route: string; op: string; method: string | null } | null = null;
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inPaths = line.startsWith("paths:");
      cur = null;
      continue;
    }
    if (!inPaths) continue;
    let m = line.match(/^ {2}(\/\S*):\s*$/);
    if (m) {
      route = m[1]!;
      cur = null;
      continue;
    }
    m = line.match(/^ {4}([a-z]+):\s*$/);
    if (m && HTTP.has(m[1]!)) {
      cur = { route, op: m[1]!.toUpperCase(), method: null };
      out.push(cur);
      continue;
    }
    m = line.match(/^ {6}x-k9o-method:\s*"?([^"\s#]+)"?\s*(#.*)?$/);
    if (m && cur) cur.method = m[1]!;
  }
  return out;
}

describe("x-k9o-method on every operation", () => {
  const ops = operations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares one", () => {
    expect(ops.filter((o) => o.method === null).map((o) => `${o.op} ${o.route}`)).toEqual([]);
  });

  test("each name is group.verb in camelCase and avoids the forbidden words", () => {
    for (const o of ops) {
      if (o.method === null) continue;
      expect(SHAPE.test(o.method)).toBe(true);
      for (const part of o.method.split(".")) expect(FORBIDDEN.has(part)).toBe(false);
    }
  });

  test("no two operations share a name", () => {
    const names = ops.map((o) => o.method).filter((n): n is string => n !== null);
    expect(new Set(names).size).toBe(names.length);
  });
});
