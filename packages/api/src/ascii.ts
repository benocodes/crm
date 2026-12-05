/** Lower-cases A to Z only: a Unicode folding would accept a different value (the Kelvin sign lowercases to "k"). */
export const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())
