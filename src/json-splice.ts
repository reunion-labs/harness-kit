/**
 * Remove values from a JSON text without re-serializing it: every byte that is
 * not part of a removed value, or of the comma and whitespace that attached it
 * to its container, stays exactly as it was. Used where harness-kit takes its
 * own entries out of a file it shares with others (client hook configs), so
 * their entries keep their formatting, key order and escapes.
 */

export type JsonPath = ReadonlyArray<string | number>;

interface Node {
  start: number;
  /** Exclusive. */
  end: number;
  kind: "object" | "array" | "scalar";
  /** Array elements, or object members in source order. */
  children: Child[];
}

interface Child {
  /** Member name for objects, index for arrays. */
  key: string | number;
  /** Start of the member: the key's opening quote for objects, the value for arrays. */
  start: number;
  value: Node;
}

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

function parse(text: string): Node {
  let at = 0;
  const fail = (what: string): never => {
    throw new Error(`not valid JSON at offset ${at}: ${what}`);
  };
  const skip = () => {
    while (at < text.length && WHITESPACE.has(text[at]!)) at++;
  };
  const string = (): string => {
    const start = at;
    at++;
    while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    if (at >= text.length) fail("unterminated string");
    at++;
    return JSON.parse(text.slice(start, at)) as string;
  };
  const value = (): Node => {
    skip();
    const start = at;
    const char = text[at];
    if (char === "{") {
      at++;
      const children: Child[] = [];
      skip();
      if (text[at] === "}") at++;
      else
        for (;;) {
          skip();
          if (text[at] !== '"') fail("expected a member name");
          const memberStart = at;
          const key = string();
          skip();
          if (text[at] !== ":") fail("expected ':'");
          at++;
          children.push({ key, start: memberStart, value: value() });
          skip();
          if (text[at] === ",") at++;
          else if (text[at] === "}") {
            at++;
            break;
          } else fail("expected ',' or '}'");
        }
      return { start, end: at, kind: "object", children };
    }
    if (char === "[") {
      at++;
      const children: Child[] = [];
      skip();
      if (text[at] === "]") at++;
      else
        for (;;) {
          const element = value();
          children.push({ key: children.length, start: element.start, value: element });
          skip();
          if (text[at] === ",") at++;
          else if (text[at] === "]") {
            at++;
            break;
          } else fail("expected ',' or ']'");
        }
      return { start, end: at, kind: "array", children };
    }
    if (char === '"') string();
    else {
      while (at < text.length && !WHITESPACE.has(text[at]!) && !",]}".includes(text[at]!)) at++;
      if (at === start) fail("expected a value");
    }
    return { start, end: at, kind: "scalar", children: [] };
  };
  const root = value();
  skip();
  if (at !== text.length) fail("unexpected content after the value");
  return root;
}

const pathKey = (path: JsonPath): string => JSON.stringify(path);

/**
 * The first object, anywhere in `text`, that has two members with one name.
 * `JSON.parse` silently keeps the last of them, and other readers may keep the
 * first, so nothing decided from the parsed value holds for such a file: what
 * looks like "nothing else is in here" may hide the other member. null when
 * every object's member names are unique.
 */
export function findDuplicateJsonMember(text: string): { name: string; path: JsonPath } | null {
  const visit = (node: Node, path: Array<string | number>): { name: string; path: JsonPath } | null => {
    if (node.kind === "object") {
      const seen = new Set<string | number>();
      for (const child of node.children) {
        if (seen.has(child.key)) return { name: String(child.key), path };
        seen.add(child.key);
      }
    }
    for (const child of node.children) {
      const found = visit(child.value, [...path, child.key]);
      if (found) return found;
    }
    return null;
  };
  return visit(parse(text), []);
}

/**
 * `text` without the values at `paths` (object members by name, array elements
 * by index). A path that names nothing is an error: the caller computed it
 * from this same text. Removing the last child leaves an empty `{}` / `[]`
 * with the container's own whitespace gone; the caller decides whether an
 * emptied container should itself be removed (pass its path instead).
 */
export function removeJsonPaths(text: string, paths: readonly JsonPath[]): string {
  if (!paths.length) return text;
  const root = parse(text);
  const removed = new Set(paths.map(pathKey));
  const found = new Set<string>();
  if (removed.has("[]")) throw new Error("cannot remove the document root");

  const render = (node: Node, path: Array<string | number>): string => {
    const below = paths.some((candidate) => candidate.length > path.length && path.every((part, index) => candidate[index] === part));
    if (!below) return text.slice(node.start, node.end);
    // JSON.parse reads the last of two members with one name; which one a path means is then a guess.
    const names = node.children.map((child) => child.key);
    if (new Set(names).size !== names.length) throw new Error(`duplicate member name under ${pathKey(path)}; not edited`);
    const kept: Array<{ child: Child; index: number }> = [];
    node.children.forEach((child, index) => {
      const key = pathKey([...path, child.key]);
      if (removed.has(key)) found.add(key);
      else kept.push({ child, index });
    });
    if (!kept.length) return node.kind === "object" ? "{}" : "[]";
    const first = node.children[0]!;
    const last = node.children.at(-1)!;
    let out = text.slice(node.start, first.start);
    kept.forEach(({ child, index }, position) => {
      // What separated this child from its predecessor in the source, comma included.
      if (position > 0) out += text.slice(node.children[index - 1]!.value.end, child.start);
      out += text.slice(child.start, child.value.start) + render(child.value, [...path, child.key]);
    });
    return out + text.slice(last.value.end, node.end);
  };

  const result = text.slice(0, root.start) + render(root, []) + text.slice(root.end);
  for (const key of removed) if (!found.has(key)) throw new Error(`JSON path not found: ${key}`);
  return result;
}
