import test from "node:test";
import assert from "node:assert/strict";
import { createRegistry, resolveActions } from "../registry.js";
import type { CompilationAction } from "../types.js";

test("resolveActions merges duplicate titles without re-registering during the merge pass", () => {
  const registry = createRegistry();
  const actions: CompilationAction[] = [
    {
      action: "create",
      path: "DreamWiki/entity/doug-engelbart.md",
      title: "Doug Engelbart",
      type: "entity",
      content: "Doug Engelbart developed augmentation systems, collaborative computing demos, and new interaction patterns.",
      tags: ["augmentation", "interfaces"],
      confidence: "high",
      related: ["[[NLS]]"],
    },
    {
      action: "create",
      path: "DreamWiki/entity/doug-engelbart-duplicate.md",
      title: "Doug Engelbart!",
      type: "entity",
      content: "Engelbart also shaped hypertext-adjacent tooling, chorded input, and the mother of all demos.",
      tags: ["hypertext", "history"],
      confidence: "medium",
      related: ["[[Hypertext]]"],
    },
  ];

  const resolved = resolveActions(registry, actions);

  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.path, "DreamWiki/entity/doug-engelbart.md");
  assert.equal(resolved[0]?.action, "update");
  assert.equal(
    resolved[0]?.reason,
    "Merged 2 actions targeting same article",
  );
  assert.deepEqual(resolved[0]?.tags, [
    "augmentation",
    "interfaces",
    "hypertext",
    "history",
  ]);
  assert.deepEqual(Object.keys(registry.slugs), ["entity:doug-engelbart"]);
});
