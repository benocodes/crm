// The Deploy to Cloudflare template ([[OPS241]] D10, D11, [[OPS784]]): stub.
export const TEMPLATE_FILES: readonly string[] = []
export const TEMPLATE_SOURCE_PIN = '0.0.0'
export interface TemplateRules {
  pin: string
  baseConfigText: string
  emptySchemaFile: string
}
export function templateProblems(_dir: string, _rules: TemplateRules): string[] {
  return []
}
export function stageTemplate(_o: {
  srcDir: string
  outDir: string
  version: string
  databaseIds: readonly string[]
}): void {
  throw new Error('not implemented')
}
export function stagedTemplateDir(serverTarball: string): string {
  return serverTarball
}
export function assertStagedTemplate(_dir: string, _version: string, _rules: Omit<TemplateRules, 'pin'>): void {}
