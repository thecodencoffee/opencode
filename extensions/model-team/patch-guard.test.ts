import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm, symlink, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { patchTargets, verifyLocalTargets } from "./patch-guard.js"
test("reject destructive, environment, ambiguous and duplicate patch headers", () => {
  for (const body of [
    "*** Delete File: a.ts",
    "*** Environment ID: remote\n*** Add File: x\n+foo",
    "*** Update File: x\n*** Move to: y\n@@\n-a\n+b",
    "*** Add File: a\n+x\n*** Add File: A\n+y",
    "*** Add File: x\n*** End File",
  ])
    expect(patchTargets("*** Begin Patch\n" + body + "\n*** End Patch")).toBeUndefined()
  expect(patchTargets("*** Begin Patch\n*** Update File: x.ts\n@@\n-a\n+b\n*** End Patch")).toEqual([
    { type: "update", path: "x.ts" },
  ])
})
test("reject existing add targets, missing updates and symlink escapes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "team-guard-"))
  try {
    await writeFile(path.join(root, "existing"), "old")
    await expect(verifyLocalTargets(root, [{ type: "add", path: "existing" }])).rejects.toThrow()
    await expect(verifyLocalTargets(root, [{ type: "update", path: "missing" }])).rejects.toThrow()
    await expect(verifyLocalTargets(root, [{ type: "add", path: "../escape" }])).rejects.toThrow()
    await mkdir(path.join(root, "real"))
    await symlink(path.join(root, "real"), path.join(root, "link"), "dir")
    await expect(verifyLocalTargets(root, [{ type: "add", path: "link/new" }])).rejects.toThrow()
    await verifyLocalTargets(root, [
      { type: "update", path: "existing" },
      { type: "add", path: "new/path" },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
