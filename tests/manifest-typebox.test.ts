import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings is a typebox 1.x object schema", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every tool input is a typebox 1.x object or union schema", () => {
    const tools = manifest.tools ?? {};
    expect(Object.keys(tools).length).toBeGreaterThan(0);
    for (const [name, tool] of Object.entries(tools)) {
      const recognised = Type.IsObject(tool.input) || Type.IsUnion(tool.input);
      expect({ name, recognised }).toEqual({ name, recognised: true });
    }
  });
});
