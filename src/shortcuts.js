// One-click Shortcuts page buttons. Root ones run through the privileged helper
// once approved; one macOS prompt approves every pending command together.
export const needsApproval = (shortcut) => Boolean(shortcut.runAsAdministrator)
  && Boolean(shortcut.command.trim())
  && shortcut.privilegedApprovedCommand !== shortcut.command.trim();

export const pendingApprovals = (shortcuts = []) => shortcuts.filter(needsApproval);

export const newShortcut = (id, group = "") => ({ id, name: "New shortcut", command: "", runAsAdministrator: false, privilegedApprovedCommand: "", group });

// macOS system colors, readable as a tint in Light and Dark.
export const GROUP_COLORS = ["#0a84ff", "#bf5af2", "#ff375f", "#ff9f0a", "#ffd60a", "#30d158", "#64d2ff", "#8e8e93"];

// Ungrouped shortcuts come first without a heading, then each group in order.
// Shortcuts keep their relative order inside a section.
export function shortcutSections(shortcuts = [], groups = []) {
  const known = new Set(groups.map((group) => group.id));
  const entries = shortcuts.map((shortcut, index) => ({ shortcut, index }));
  return [
    { group: null, entries: entries.filter(({ shortcut }) => !known.has(shortcut.group)) },
    ...groups.map((group) => ({ group, entries: entries.filter(({ shortcut }) => shortcut.group === group.id) })),
  ];
}

// Rebuilds the shortcut list from the page order after a drag: each tile joins
// the group of the nearest heading above it.
export function reorderFromLayout(shortcuts, layout) {
  const byId = new Map(shortcuts.map((shortcut) => [shortcut.id, shortcut]));
  let group = "";
  const ordered = [];
  for (const item of layout) {
    if (item.group !== undefined) group = item.group;
    else if (byId.has(item.shortcut)) {
      const shortcut = byId.get(item.shortcut);
      byId.delete(item.shortcut);
      ordered.push({ ...shortcut, group });
    }
  }
  return [...ordered, ...byId.values()];
}
