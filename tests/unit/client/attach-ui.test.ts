import { describe, expect, test } from "bun:test";
import { dropEffectFor, hasDraggedFiles, pointInRect } from "../../../client/agent/attach-ui";

describe("agent pane drag-and-drop helpers", () => {
  test("dropEffectFor picks an effect compatible with effectAllowed", () => {
    expect(dropEffectFor(undefined)).toBe("copy");
    expect(dropEffectFor("all")).toBe("copy");
    expect(dropEffectFor("uninitialized")).toBe("copy");
    expect(dropEffectFor("copy")).toBe("copy");
    expect(dropEffectFor("copyMove")).toBe("copy");
    expect(dropEffectFor("copyLink")).toBe("copy");
    expect(dropEffectFor("move")).toBe("move");
    expect(dropEffectFor("linkMove")).toBe("move");
    expect(dropEffectFor("link")).toBe("link");
  });

  test("hasDraggedFiles detects files from types, items, or files list", () => {
    expect(hasDraggedFiles(null)).toBe(false);
    expect(hasDraggedFiles({ types: ["text/plain"], items: [] as unknown as DataTransferItemList, files: [] as unknown as FileList })).toBe(
      false
    );
    expect(hasDraggedFiles({ types: ["Files"], items: [] as unknown as DataTransferItemList, files: [] as unknown as FileList })).toBe(
      true
    );
    expect(
      hasDraggedFiles({
        types: [],
        items: [{ kind: "file" }] as unknown as DataTransferItemList,
        files: [] as unknown as FileList,
      })
    ).toBe(true);
    expect(
      hasDraggedFiles({
        types: [],
        items: [] as unknown as DataTransferItemList,
        files: [{ name: "a.png" }] as unknown as FileList,
      })
    ).toBe(true);
  });

  test("pointInRect checks strict interior and rejects (0, 0) synthetic leaves", () => {
    const r = { left: 16, right: 396, top: 8, bottom: 784 };
    expect(pointInRect(200, 400, r)).toBe(true);
    expect(pointInRect(0, 0, r)).toBe(false);
    expect(pointInRect(16, 400, r)).toBe(false);
    expect(pointInRect(396, 400, r)).toBe(false);
    expect(pointInRect(420, 400, r)).toBe(false);
    expect(pointInRect(0, 0, { left: 0, right: 300, top: 0, bottom: 600 })).toBe(false);
  });
});
