/** A refusal or failure the agent can act on: what happened and what to do next. */
export class IcarusError extends Error {
  readonly code: string
  readonly fix: string | undefined

  constructor(code: string, message: string, fix?: string) {
    super(message)
    this.name = 'IcarusError'
    this.code = code
    this.fix = fix
  }

  toText(): string {
    return this.fix ? `${this.message} ${this.fix}` : this.message
  }
}

export function errorText(error: unknown): string {
  if (error instanceof IcarusError) return error.toText()
  return error instanceof Error ? error.message : String(error)
}
