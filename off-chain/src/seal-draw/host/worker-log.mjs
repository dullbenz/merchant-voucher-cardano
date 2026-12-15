import { readFileSync } from "node:fs"

// Only serialize fields useful for diagnosis. Never serialize request objects or bodies.
export function formatWorkerError(error, secrets = []) {
  const redact = value => {
    let text = String(value)
    for (const secret of secrets) if (secret) text = text.split(secret).join("[redacted]")
    return text
      .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted URL]")
      .replace(/(authorization|api[_-]?key|project[_-]?id|token|mnemonic|password|secret)(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer\s+)?[^\s,;}]+)/gi, "$1$2[redacted]")
      .replace(/\b[a-f0-9]{128,}\b/gi, "[redacted transaction bytes]")
      .slice(0, 12000)
  }
  const seen = new Set()
  function visit(value, depth) {
    if (depth >= 6 || seen.has(value)) return { message:"[nested error omitted]" }
    if (value === null || typeof value !== "object") return { message:redact(value) }
    seen.add(value)
    const out = {}
    for (const key of ["name","message","code","status","stack"]) {
      const field = value[key]
      if (typeof field === "string") out[key] = redact(field)
      if (typeof field === "number") out[key] = field
    }
    if (value.cause !== undefined) out.cause = visit(value.cause, depth+1)
    if (Array.isArray(value.errors)) out.errors = value.errors.slice(0, 3).map(item => visit(item, depth+1))
    if (!Object.keys(out).length) out.message = "[non-Error object omitted]"
    return out
  }
  return visit(error, 0)
}

export function logWorkerError(event, context, error, env = process.env) {
  const secrets = [env.DEMETER_API_KEY]
  try {
    const provider = readFileSync(env.SD_PROVIDER, "utf8")
    const key = provider.match(/^\s*DEMETER_API_KEY\s*=\s*['"]?([^'"\s#]+)/m)?.[1]
    if (key) secrets.push(key)
  } catch { /* missing provider file can itself be the original error */ }
  try {
    const words = readFileSync(env.SD_WORKER_MNEMONIC_FILE, "utf8").trim()
    if (words) secrets.push(words, words.split(/\s+/).join(" "))
  } catch { /* observe mode has no signer */ }
  console.error(JSON.stringify({ event, ...context, error:formatWorkerError(error, secrets) }))
}
