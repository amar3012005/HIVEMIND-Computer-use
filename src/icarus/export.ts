/**
 * The six tools as each model service takes them, for agents that do not speak
 * MCP. They are read from the running server, so they cannot drift from it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { connect } from './bench.js'

export const FORMATS = ['mcp', 'openai', 'anthropic', 'gemini'] as const
export type Format = typeof FORMATS[number]

export interface Tool { name: string; description: string; inputSchema: Record<string, unknown> }

/** Asks a server of our own for its tools. It keeps its files in a folder that is removed again. */
export async function listTools(): Promise<Tool[]> {
  const folder = mkdtempSync(path.join(tmpdir(), 'icarus-tools-'))
  try {
    const agent = await connect({ ICARUS_HOME: folder, ICARUS_CONSOLE_OPEN: '0' })
    try {
      return ((await agent.tools()) as { tools: Tool[] }).tools
    } finally {
      await agent.close()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

// What Gemini's Schema type takes; anything else is refused by the service.
const GEMINI_KEYS = new Set(['type', 'format', 'title', 'description', 'nullable', 'enum', 'items', 'minItems', 'maxItems', 'properties', 'required', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'anyOf', 'default'])

function forGemini(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (!GEMINI_KEYS.has(key)) continue
    // Bounds that only say "a whole number" are noise, and too large for some services.
    if ((key === 'minimum' || key === 'maximum') && Math.abs(value as number) >= Number.MAX_SAFE_INTEGER) continue
    if (key === 'properties') out[key] = Object.fromEntries(Object.entries(value as object).map(([name, child]) => [name, forGemini(child)]))
    else if (key === 'items') out[key] = forGemini(value)
    else if (key === 'anyOf') out[key] = (value as unknown[]).map(forGemini)
    // Whole-number bounds are 64-bit there, which JSON carries as text.
    else if (/^(?:min|max)(?:Items|Length)$/.test(key)) out[key] = String(value)
    else out[key] = value
  }
  return out
}

const plain = (schema: Record<string, unknown>): Record<string, unknown> => {
  const { $schema: _, ...rest } = schema
  return rest
}

export function exportTools(tools: Tool[], format: Format): unknown {
  switch (format) {
    case 'openai':
      return tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: plain(t.inputSchema) } }))
    case 'anthropic':
      return tools.map(t => ({ name: t.name, description: t.description, input_schema: plain(t.inputSchema) }))
    case 'gemini':
      return [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: forGemini(t.inputSchema) })) }]
    default:
      return tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
  }
}
