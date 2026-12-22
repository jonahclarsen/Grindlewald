// Presets and lights are looked up by name, ignoring case, and sync keeps only
// one record per name, so two with the same name would lose one of them.
const taken = (names, name) => names.some((other) => other.toLowerCase() === name.toLowerCase());

export function freeName(names, wanted) {
  if (!taken(names, wanted)) return wanted;
  let suffix = 2;
  while (taken(names, `${wanted} ${suffix}`)) suffix += 1;
  return `${wanted} ${suffix}`;
}

export function nextPresetName(names) {
  let number = names.length + 1;
  while (taken(names, `preset-${number}`)) number += 1;
  return `preset-${number}`;
}
