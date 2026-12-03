export type AllRowsErrorCode =
  | 'MISSING_ORDER_BY'
  | 'BAD_OPTION'
  | 'NOT_A_LIST'
  | 'PAGE_FAILED'
  | 'MAX_ROWS_EXCEEDED'
  | 'CUT_OFF'

/** Every error this library throws. Check `code` to tell them apart. */
export class AllRowsError extends Error {
  readonly code: AllRowsErrorCode

  constructor(code: AllRowsErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AllRowsError'
    this.code = code
  }
}
