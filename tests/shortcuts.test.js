import assert from "node:assert/strict";
import test from "node:test";
import { needsApproval, newShortcut, pendingApprovals, reorderFromLayout, shortcutSections } from "../src/shortcuts.js";

test("only changed root commands need approval", () => {
  const shortcut = { ...newShortcut("a"), command: "pmset -a lowpowermode 1 ", runAsAdministrator: true };
  assert.equal(needsApproval(shortcut), true);
  shortcut.privilegedApprovedCommand = "pmset -a lowpowermode 1";
  assert.equal(needsApproval(shortcut), false);
  shortcut.command = "pmset -a lowpowermode 0";
  assert.equal(needsApproval(shortcut), true);
  assert.equal(needsApproval({ ...shortcut, runAsAdministrator: false }), false);
  assert.equal(needsApproval({ ...shortcut, command: "  " }), false);
  assert.deepEqual(pendingApprovals([shortcut, newShortcut("b")]), [shortcut]);
  assert.deepEqual(pendingApprovals(undefined), []);
});

test("sections list ungrouped shortcuts first, then groups in order", () => {
  const groups = [{ id: "g2", name: "Two" }, { id: "g1", name: "One" }];
  const shortcuts = [newShortcut("a", "g1"), newShortcut("b"), newShortcut("c", "g2"), newShortcut("d", "gone"), newShortcut("e", "g1")];
  const sections = shortcutSections(shortcuts, groups);
  assert.deepEqual(sections.map(({ group, entries }) => [group?.id ?? null, entries.map(({ shortcut }) => shortcut.id)]),
    [[null, ["b", "d"]], ["g2", ["c"]], ["g1", ["a", "e"]]]);
});

test("dragging a tile under another heading moves it into that group", () => {
  const shortcuts = [newShortcut("a", "g1"), newShortcut("b", "g1"), newShortcut("c", "g2")];
  const result = reorderFromLayout(shortcuts, [
    { group: "g1" }, { shortcut: "b" }, { group: "g2" }, { shortcut: "a" }, { shortcut: "c" },
  ]);
  assert.deepEqual(result.map(({ id, group }) => [id, group]), [["b", "g1"], ["a", "g2"], ["c", "g2"]]);
  // Tiles missing from the layout (for example, mid re-render) are kept.
  assert.equal(reorderFromLayout(shortcuts, [{ shortcut: "c" }]).length, 3);
});
