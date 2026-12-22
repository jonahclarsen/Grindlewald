import test from "node:test";
import assert from "node:assert/strict";
import { freeName, nextPresetName } from "../src/names.js";

test("a taken name gets the next free number, ignoring case", () => {
  assert.equal(freeName([], "Lamp"), "Lamp");
  assert.equal(freeName(["lamp"], "Lamp"), "Lamp 2");
  assert.equal(freeName(["Lamp", "Lamp 2"], "Lamp"), "Lamp 3");
});

test("a new preset never reuses a name after an earlier one was deleted", () => {
  assert.equal(nextPresetName([]), "preset-1");
  assert.equal(nextPresetName(["preset-2", "preset-3"]), "preset-4");
  assert.equal(nextPresetName(["preset-1", "preset-3"]), "preset-4");
});
