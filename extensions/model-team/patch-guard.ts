import { lstat, realpath } from "node:fs/promises"
import path from "node:path"

export type Target = { type: "add" | "update"; path: string }

// Only accept native add/update syntax with canonical headers. The host's native patch
// tool is responsible for complete hunk parsing and permission-checked application.
export function patchTargets(text: string): Target[] | undefined {
  const lines = text.trim().replace(/\r\n/g, "\n").split("\n")
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return
  const targets: Target[] = []
  const seen = new Set<string>()
  let current: Target | undefined
  let body = 0
  for (const line of lines.slice(1, -1)) {
    const header = /^\*\*\* (Add|Update) File: (.+)$/.exec(line)
    if (header) {
      if (current && body === 0) return
      const file = header[2]!
      if (file !== file.trim() || seen.has(file.toLowerCase())) return
      current = { type: header[1] === "Add" ? "add" : "update", path: file }
      targets.push(current)
      seen.add(file.toLowerCase())
      body = 0
      continue
    }
    if (!current) return
    // The native parser trims potential operation headers: never allow ambiguity.
    if (line.trim().startsWith("*** ") && !line.startsWith("+") && !line.startsWith("-")) {
      if (current.type === "update" && line === "*** End of File") continue
      return
    }
    if (current.type === "add" ? !line.startsWith("+") : !/^(?:@@(?: .*)?$|[ +\-])/.test(line)) return
    body++
  }
  return current && body > 0 ? targets : undefined
}

// Prevent accidental replacement, path traversal and symlink escapes before native application.
// Only local-project builds are supported; the native patch tool still performs its own checks.
export async function verifyLocalTargets(root: string, targets: readonly Target[]) {
  const base = await realpath(root)
  for (const target of targets) {
    const parts = target.path.split("/")
    if (parts.some((p) => !p || p === "." || p === ".." || /[\\:\u0000-\u001f]/.test(p)))
      throw new Error("Unsafe target")
    let cursor = base
    for (let i = 0; i < parts.length; i++) {
      cursor = path.join(cursor, parts[i]!)
      const leaf = i === parts.length - 1
      try {
        const info = await lstat(cursor)
        if (info.isSymbolicLink()) throw new Error("Symlink target is not allowed: " + target.path)
        if (leaf && (target.type === "add" || !info.isFile()))
          throw new Error("Target already exists or is not a file: " + target.path)
        if (!leaf && !info.isDirectory()) throw new Error("Target parent is not a directory: " + target.path)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
        if (target.type === "update") throw new Error("Missing update target: " + target.path)
        break
      }
    }
  }
}
