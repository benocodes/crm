/** A value as one word of a command line a person pastes into a shell: bare when it is plain, else single-quoted. */
export const shellWord = (v: string): string => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`)
