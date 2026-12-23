// Words the engine worker hands the page, which writes them in its language (wordsOf, ./index.ts), since the worker loads
// no catalogue. Imports nothing, so the worker can write them too.

export type Said = string | SaidMessage

export type SaidMessage = { readonly message: string, readonly values?: Readonly<Record<string, string | number>> }

/**
 * Named as react-intl's, so the linter and `npm run i18n:check` read each call as they read every `intl.formatMessage`.
 * No description, since the page reads the id as the English.
 */
export const forPage = {
  formatMessage: (descriptor: { id: string, defaultMessage: string }, values?: SaidMessage['values']): SaidMessage =>
    values ? { message: descriptor.id, values } : { message: descriptor.id },
}
