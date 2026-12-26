import type { AgentFailure } from './analytics-queue'

/** An error with a plain message for everyone, and technical detail shown on request. */
export class DetailedError extends Error {
  constructor(
    message: string,
    readonly detail: string | null,
  ) {
    super(message)
  }
}

/**
 * An agent failure Gui tells apart (a CLI too old, its process quitting, a known turn error),
 * named for usage data by `failure`; the message is still what the user reads.
 */
export class AgentError extends DetailedError {
  constructor(
    message: string,
    detail: string | null,
    readonly failure: AgentFailure,
  ) {
    super(message, detail)
  }
}

/** The user's own CLI is older than Gui runs: which version it is, and what updates it. */
export class AgentTooOldError extends AgentError {
  constructor(
    message: string,
    readonly version: string,
    readonly command: string,
  ) {
    super(message, null, 'too_old')
  }
}

/** The agent runs in WSL: a Linux program, which can't work in Windows folders. */
export class AgentInWslError extends DetailedError {
  constructor(name: string, detail: string) {
    super(
      `This ${name} runs in WSL and can’t open Windows folders. Install ${name} on Windows to use it in Gui.`,
      detail,
    )
  }
}

/** Something Gui waited on ran out of time: an agent's check, or reading its version. */
export class TimeoutError extends DetailedError {}

export function describeError(error: unknown): { message: string; detail: string | null } {
  if (error instanceof DetailedError) return { message: error.message, detail: error.detail }
  return { message: error instanceof Error ? error.message : String(error), detail: null }
}

/** A page capture the page reloaded, navigated or crashed under (inspector.ts). */
export class CaptureInterrupted extends Error {
  constructor() {
    super('The page reloaded or navigated during the capture')
  }
}
