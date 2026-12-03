// A very small test runner for the API check: groups of named
// steps, each of which passes, fails or is skipped with a reason.

import type { ApiResponse, Exchange } from '../client.ts'
import type { ApiErrorBody } from '../types.ts'

export type Outcome = 'pass' | 'fail' | 'skip'

export interface StepResult {
  group: string
  name: string
  outcome: Outcome
  /** Why it failed or was skipped. */
  detail: string | null
  /** The request and response behind a failure, when there was one. */
  exchange: Exchange | null
}

/** What a run with the reservation checks holds. It is announced before the first reservation request and is part of the report. */
export interface Hold {
  /** The run's own reference. Every reference the run uses is this one, or this one followed by a hyphen and a word. */
  reference: string
  productId: string
  productNumber: string
  /** True when the operator named the product, false when the check picked it. */
  named: boolean
}

/** The two lines that tell an operator what a run holds, without indentation. */
export function holdLines(hold: Hold): string[] {
  return [
    `This run's reference: ${hold.reference}`,
    `Product it reserves:  ${hold.productId}, number ${hold.productNumber} (${hold.named ? 'the product you named' : 'picked by the check'})`,
  ]
}

export interface Report {
  apiUrl: string
  startedAt: string
  durationMs: number
  /** The reference and product the reservation checks held; null when the run reserved nothing. */
  hold: Hold | null
  results: StepResult[]
  passed: number
  failed: number
  skipped: number
  ok: boolean
}

class Skipped extends Error {}

class Failed extends Error {
  readonly exchange: Exchange | null

  constructor(message: string, exchange: Exchange | null = null) {
    super(message)
    this.exchange = exchange
  }
}

/** Ends the current step as skipped. */
export function skip(reason: string): never {
  throw new Skipped(reason)
}

/** Ends the current step as failed unless `condition` holds. */
export function expect(condition: unknown, message: string, response?: ApiResponse): asserts condition {
  if (!condition) throw new Failed(message, response?.exchange ?? null)
}

export function expectStatus(response: ApiResponse, status: number): void {
  if (response.status === 0) throw new Failed(`No response: ${errorOf(response)?.message ?? 'unknown error'}`, response.exchange)
  expect(response.status === status, `Expected status ${status}, got ${response.status}${describeError(response)}.`, response)
}

/** The response must be an error in the documented format with this status and code. */
export function expectError(response: ApiResponse, status: number, code: string): void {
  expectStatus(response, status)
  const error = errorOf(response)
  expect(error, 'The error response is not in the documented format { "error": { "code", "message", "status" } }.', response)
  expect(error.code === code, `Expected error code "${code}", got "${error.code}".`, response)
  expect(typeof error.message === 'string' && error.message.length > 0, 'The error has no message.', response)
  expect(error.status === status, `The error body says status ${error.status}; the response status is ${status}.`, response)
}

function errorOf(response: ApiResponse): ApiErrorBody['error'] | undefined {
  const error = (response.body as Partial<ApiErrorBody> | null)?.error
  return error && typeof error === 'object' && typeof error.code === 'string' ? error : undefined
}

function describeError(response: ApiResponse): string {
  const error = errorOf(response)
  return error ? ` (${error.code}: ${error.message})` : ''
}

export interface Group {
  /** Runs one step. A step that throws anything other than a skip is a failure. */
  step(name: string, body: () => Promise<void> | void): Promise<void>
  /** Skips every step of the group from here on, with this reason. */
  skipRest(reason: string): void
}

export class Run {
  readonly results: StepResult[] = []
  readonly #onResult: ((result: StepResult) => void) | undefined

  constructor(onResult?: (result: StepResult) => void) {
    this.#onResult = onResult
  }

  async group(name: string, body: (group: Group) => Promise<void>): Promise<void> {
    const record = (step: string, outcome: Outcome, detail: string | null, exchange: Exchange | null): void => {
      const result: StepResult = { group: name, name: step, outcome, detail, exchange }
      this.results.push(result)
      this.#onResult?.(result)
    }

    let skipReason: string | null = null

    await body({
      step: async (step, run) => {
        if (skipReason !== null) return record(step, 'skip', skipReason, null)
        try {
          await run()
          record(step, 'pass', null, null)
        } catch (error) {
          if (error instanceof Skipped) record(step, 'skip', error.message, null)
          else if (error instanceof Failed) record(step, 'fail', error.message, error.exchange)
          else record(step, 'fail', error instanceof Error ? error.message : String(error), exchangeOf(error))
        }
      },
      skipRest: (reason) => {
        skipReason = reason
      },
    })
  }

  report(apiUrl: string, startedAt: Date, hold: Hold | null): Report {
    const count = (outcome: Outcome): number => this.results.filter((result) => result.outcome === outcome).length
    return {
      apiUrl,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      hold,
      results: this.results,
      passed: count('pass'),
      failed: count('fail'),
      skipped: count('skip'),
      ok: count('fail') === 0,
    }
  }
}

function exchangeOf(error: unknown): Exchange | null {
  const exchange = (error as { exchange?: Exchange } | null)?.exchange
  return exchange && typeof exchange === 'object' ? exchange : null
}
