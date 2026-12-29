import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isRefusal, planCodexConfigRemoval, planCursorRemoval, planGroupStyleRemoval, type HookConfigRefusal, type HookConfigRemoval } from "../src/hook-removal";
import { findDuplicateJsonMember, removeJsonPaths } from "../src/json-splice";

/** A plan that goes ahead; a refusal here is a test failure with its reason. */
function planned(plan: HookConfigRemoval | HookConfigRefusal): HookConfigRemoval {
  assert.ok(!isRefusal(plan), isRefusal(plan) ? plan.refused : "");
  return plan;
}

// Taking a value out of a JSON text must leave every other byte where it was:
// harness-kit removes its own entries from files that also hold other people's.

test("removing array elements keeps the others, their separators and the brackets as written", () => {
  const text = '[ "a",\t"b" ,\n  "c" ]';
  assert.equal(removeJsonPaths(text, [[0]]), '[ "b" ,\n  "c" ]');
  assert.equal(removeJsonPaths(text, [[1]]), '[ "a" ,\n  "c" ]');
  assert.equal(removeJsonPaths(text, [[2]]), '[ "a",\t"b" ]');
  assert.equal(removeJsonPaths(text, [[0], [2]]), '[ "b" ]');
  assert.equal(removeJsonPaths(text, [[0], [1]]), '[ "c" ]');
  // The last child gone: an empty container, without the whitespace that surrounded the children.
  assert.equal(removeJsonPaths(text, [[0], [1], [2]]), "[]");
  assert.equal(removeJsonPaths("  [1]\n", [[0]]), "  []\n");
  assert.equal(removeJsonPaths(text, []), text);
});

test("removing object members keeps the other members byte for byte, wherever they are", () => {
  const text = '{\n\t"keep": {"a":1,  "b": [1,2]},\n\t"drop": true,\n\t"last" : "x"\n}\n';
  assert.equal(removeJsonPaths(text, [["drop"]]), '{\n\t"keep": {"a":1,  "b": [1,2]},\n\t"last" : "x"\n}\n');
  assert.equal(removeJsonPaths(text, [["keep"]]), '{\n\t"drop": true,\n\t"last" : "x"\n}\n');
  assert.equal(removeJsonPaths(text, [["last"]]), '{\n\t"keep": {"a":1,  "b": [1,2]},\n\t"drop": true\n}\n');
  assert.equal(removeJsonPaths(text, [["keep", "b", 0]]), '{\n\t"keep": {"a":1,  "b": [2]},\n\t"drop": true,\n\t"last" : "x"\n}\n');
  assert.equal(removeJsonPaths(text, [["keep", "a"], ["last"]]), '{\n\t"keep": {"b": [1,2]},\n\t"drop": true\n}\n');
  assert.equal(removeJsonPaths(text, [["keep"], ["drop"], ["last"]]), "{}\n");
});

test("strings that look like structure, escapes and odd whitespace are not mistaken for it", () => {
  const text = '{"a": "x\\"],{", "b": ["\\\\", "}"],\r\n "c": "\\u00e9\\n", "d": -1.5e3, "e": null}';
  const result = removeJsonPaths(text, [["b", 0], ["d"]]);
  assert.equal(result, '{"a": "x\\"],{", "b": ["}"],\r\n "c": "\\u00e9\\n", "e": null}');
  assert.deepEqual(JSON.parse(result), { a: 'x"],{', b: ["}"], c: "é\n", e: null });
});

test("a path that names nothing, the document root, or a text that is not JSON is an error, not a guess", () => {
  assert.throws(() => removeJsonPaths('{"a": [1]}', [["a", 3]]), /JSON path not found: \["a",3\]/);
  assert.throws(() => removeJsonPaths('{"a": [1]}', [["b"]]), /JSON path not found/);
  assert.throws(() => removeJsonPaths('{"a": 1}', [[]]), /cannot remove the document root/);
  assert.throws(() => removeJsonPaths('{"a": 1} trailing', [["a"]]), /not valid JSON/);
  assert.throws(() => removeJsonPaths('{"a": [1,}', [["a", 0]]), /not valid JSON/);
  // Two members with one name: JSON.parse reads the last, so which one a path means is a guess.
  assert.throws(() => removeJsonPaths('{"a": [1], "b": 2, "a": [3]}', [["a", 0]]), /duplicate member name under \[\]; not edited/);
  assert.equal(removeJsonPaths('{"x": {"a": 1, "a": 2}, "y": [1, 2]}', [["y", 0]]), '{"x": {"a": 1, "a": 2}, "y": [2]}', "a duplicate elsewhere is not on the way");
});

const OURS = { marker: "ours" };
const isOurs = (hook: unknown) => (hook as { marker?: unknown })?.marker === "ours";
const ourEntries = (group: Record<string, unknown>) => {
  const entries = (group.hooks as unknown[]).flatMap((hook, index) => (isOurs(hook) ? [index] : []));
  return entries.length ? entries : null;
};

test("a group-style config loses our entries, then every container that held nothing else, then itself", () => {
  // Only ours: nothing is worth keeping.
  const only = JSON.stringify({ hooks: { SessionStart: [{ hooks: [OURS] }], Stop: [{ hooks: [OURS] }] } }, null, 2) + "\n";
  assert.deepEqual(planGroupStyleRemoval(only, ourEntries), { managed: 2, after: null, otherHooks: 0, otherKeys: [] });

  // Ours next to others, in a file somebody formatted by hand.
  const mixed = [
    "{",
    '    "permissions": { "allow": ["Bash(ls:*)"] },',
    '    "hooks": {',
    '        "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "echo pre" } ] } ],',
    '        "SessionStart": [ { "hooks": [ {"marker": "ours"} ] } ],',
    '        "Stop": [',
    '            { "hooks": [ { "type": "command", "command": "echo theirs" }, {"marker": "ours"} ] },',
    '            { "hooks": [ {"marker": "ours"} ] }',
    "        ]",
    "    }",
    "}",
    "",
  ].join("\n");
  const plan = planned(planGroupStyleRemoval(mixed, ourEntries));
  assert.deepEqual({ managed: plan.managed, otherHooks: plan.otherHooks, otherKeys: plan.otherKeys }, { managed: 3, otherHooks: 2, otherKeys: ["permissions"] });
  assert.equal(
    plan.after,
    [
      "{",
      '    "permissions": { "allow": ["Bash(ls:*)"] },',
      '    "hooks": {',
      '        "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "echo pre" } ] } ],',
      '        "Stop": [',
      '            { "hooks": [ { "type": "command", "command": "echo theirs" } ] }',
      "        ]",
      "    }",
      "}",
      "",
    ].join("\n"),
  );

  // Nothing of ours: the same bytes, and an empty list somebody wrote is theirs.
  const foreign = '{ "hooks": { "Stop": [], "SessionStart": [ { "hooks": [ { "type": "command", "command": "echo hi" } ] } ] } }';
  assert.deepEqual(planGroupStyleRemoval(foreign, ourEntries), { managed: 0, after: foreign, otherHooks: 1, otherKeys: [] });
  const withEmpty = '{"hooks": {"Stop": [], "SessionStart": [{"hooks": [{"marker": "ours"}]}]}, "model": "x"}';
  assert.equal(planned(planGroupStyleRemoval(withEmpty, ourEntries)).after, '{"hooks": {"Stop": []}, "model": "x"}');

  // Shapes the client would not read are not ours to edit.
  for (const text of ["[]", '{"hooks": []}', "{ not json"]) assert.deepEqual(planGroupStyleRemoval(text, ourEntries), { refused: "not a JSON object with a `hooks` object" });
});

test("two members with one name anywhere in a config refuse the whole file, before anything is decided from it", () => {
  assert.equal(findDuplicateJsonMember('{"a": {"b": [1, {"c": 1}]}, "d": 2}'), null);
  assert.deepEqual(findDuplicateJsonMember('{"a": 1, "b": 2, "a": 3}'), { name: "a", path: [] });
  assert.deepEqual(findDuplicateJsonMember('{"a": {"b": [1, {"c": 1, "c": 2}]}}'), { name: "c", path: ["a", "b", 1] });
  // Same name at different levels, or in different objects, is not a duplicate.
  assert.equal(findDuplicateJsonMember('{"hooks": {"hooks": [{"hooks": 1}, {"hooks": 2}]}}'), null);

  const ours = '{"hooks": [{"marker": "ours"}]}';
  const theirs = '{"hooks": [{"type": "command", "command": "echo theirs"}]}';
  // JSON.parse sees only the last member each time: "nothing but ours", for a file that holds somebody's hook.
  const cases: Array<[text: string, where: string]> = [
    [`{"hooks": {"Stop": [${theirs}]}, "hooks": {"Stop": [${ours}]}}`, 'two members are named "hooks" at the top level'],
    [`{"hooks": {"Stop": [${theirs}], "Stop": [${ours}]}}`, 'two members are named "Stop" in hooks'],
    [`{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo theirs"}], "hooks": [{"marker": "ours"}]}]}}`, 'two members are named "hooks" in hooks.Stop[0]'],
    [`{"hooks": {"Stop": [{"hooks": [{"marker": "theirs", "marker": "ours"}]}]}}`, 'two members are named "marker" in hooks.Stop[0].hooks[0]'],
    // Nowhere near the hooks: still a file whose meaning depends on the reader.
    [`{"permissions": {"allow": ["a"], "allow": ["b"]}, "hooks": {"Stop": [${ours}]}}`, 'two members are named "allow" in permissions'],
  ];
  for (const [text, where] of cases) {
    assert.deepEqual(planGroupStyleRemoval(text, ourEntries), { refused: `${where}, and JSON readers keep only one of them` }, text);
    // Why the parsed value cannot be trusted here: the member that held somebody's hook is not in it.
    if (text.includes("theirs")) assert.equal(JSON.stringify(JSON.parse(text)).includes("theirs"), false, text);
  }
  assert.deepEqual(
    planCursorRemoval('{"version": 1, "hooks": {"stop": [{"command": "echo theirs"}], "stop": [{"marker": "ours"}]}}', isOurs),
    { refused: 'two members are named "stop" in hooks, and JSON readers keep only one of them' },
  );
});

test("a Cursor config counts its version line as boilerplate only when nothing else is left", () => {
  const only = JSON.stringify({ version: 1, hooks: { sessionStart: [OURS], stop: [OURS] } }, null, 2) + "\n";
  assert.deepEqual(planCursorRemoval(only, isOurs), { managed: 2, after: null, otherHooks: 0, otherKeys: [] });

  const mixed = '{\n  "version": 1,\n  "hooks": {\n    "sessionStart": [{"marker": "ours"}],\n    "stop": [{"command": "echo theirs"}, {"marker": "ours"}]\n  }\n}\n';
  assert.equal(planned(planCursorRemoval(mixed, isOurs)).after, '{\n  "version": 1,\n  "hooks": {\n    "stop": [{"command": "echo theirs"}]\n  }\n}\n');
  // Another version number is somebody's choice, so the file stays.
  const versioned = '{"version": 2, "hooks": {"stop": [{"marker": "ours"}]}}';
  assert.deepEqual(planCursorRemoval(versioned, isOurs), { managed: 1, after: '{"version": 2}', otherHooks: 0, otherKeys: ["version"] });
});

test("the Codex feature flag is removed only where install-hooks marked it, restoring the file it found", () => {
  const MARK = "# harness-kit: required for project lifecycle hooks";
  // install-hooks created the file.
  assert.deepEqual(planCodexConfigRemoval(`[features]\n${MARK}\nhooks = true\n`), { state: "removed", after: null });
  // The header is not known to be ours once anything else is in the file: an empty [features]
  // that was there before the install looks exactly the same. It stays; an empty table sets nothing.
  assert.deepEqual(planCodexConfigRemoval(`model = "x"\n\n[features]\n${MARK}\nhooks = true\n`), { state: "removed", after: 'model = "x"\n\n[features]\n' });
  assert.deepEqual(planCodexConfigRemoval(`[features]\r\n${MARK}\r\nhooks = true\r\nother = 1\r\n`), { state: "removed", after: "[features]\r\nother = 1\r\n" });
  // It added the line to a table that was there: the table stays, with or without other keys.
  assert.deepEqual(planCodexConfigRemoval(`[features]\n${MARK}\nhooks = true\nother = 1\n\n[mcp]\nx = 1\n`), { state: "removed", after: "[features]\nother = 1\n\n[mcp]\nx = 1\n" });
  assert.deepEqual(planCodexConfigRemoval(`[features]\n${MARK}\nhooks = true\n\n[mcp]\nx = 1\n`), { state: "removed", after: "[features]\n\n[mcp]\nx = 1\n" });
  // A flag without the marker was there before, or was changed in place: not known to be ours.
  for (const text of ["[features]\nhooks = true\n", "[features]\ncodex_hooks = true\n", `[features]\n${MARK}\nhooks = false\n`])
    assert.deepEqual(planCodexConfigRemoval(text), { state: "unmarked", after: text });
  assert.deepEqual(planCodexConfigRemoval('model = "x"\n[mcp]\nhooks = true\n'), { state: "absent", after: 'model = "x"\n[mcp]\nhooks = true\n' });
  // The marked pair under another table, or the marker without the line it marks, is not the setting install-hooks writes.
  for (const text of [`[mcp]\n${MARK}\nhooks = true\n`, `[features]\n${MARK}\nother = 1\n`, `${MARK}\nhooks = true\n`])
    assert.deepEqual(planCodexConfigRemoval(text), { state: "absent", after: text });
});
