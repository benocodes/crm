// The build of `@vibase/connector-sandbox` ([[CHN1071]] D4, D6), as `buildAutomation` builds its package: the package's own pinned TypeScript compiles `src/index.ts` into `<outDir>/dist/`.
// Its one import, `@vibase/connector`, is mapped to the kit's built declarations (`kitDistDir`) and left external in the output.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ReleaseRefusal } from './errors.js'

const SANDBOX = fileURLToPath(new URL('../../connector-sandbox/', import.meta.url))

interface PackageTypeScript {
  ScriptTarget: { ES2022: number }
  ModuleKind: { NodeNext: number }
  ModuleResolutionKind: { NodeNext: number }
  createProgram(o: { rootNames: string[]; options: Record<string, unknown> }): {
    emit(): { emitSkipped: boolean; diagnostics: readonly unknown[] }
  }
  getPreEmitDiagnostics(program: unknown): readonly unknown[]
  formatDiagnostics(
    d: readonly unknown[],
    host: { getCanonicalFileName(f: string): string; getCurrentDirectory(): string; getNewLine(): string },
  ): string
}

/** Emits ES2022 ESM `.js` and a `.d.ts` per module, NodeNext, no source maps. */
export async function buildSandbox(o: { outDir: string; kitDistDir: string }): Promise<void> {
  const ts = createRequire(join(SANDBOX, 'package.json'))('typescript') as PackageTypeScript
  const program = ts.createProgram({
    rootNames: [join(SANDBOX, 'src', 'index.ts')],
    options: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      types: [],
      strict: true,
      skipLibCheck: true,
      declaration: true,
      sourceMap: false,
      declarationMap: false,
      baseUrl: SANDBOX,
      paths: { '@vibase/connector': [join(o.kitDistDir, 'index.d.ts')] },
      rootDir: join(SANDBOX, 'src'),
      outDir: join(o.outDir, 'dist'),
    },
  })
  const result = program.emit()
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics]
  if (result.emitSkipped || diagnostics.length > 0)
    throw new ReleaseRefusal(
      `@vibase/connector-sandbox does not build: ${ts
        .formatDiagnostics(diagnostics, {
          getCanonicalFileName: (f: string) => f,
          getCurrentDirectory: () => SANDBOX,
          getNewLine: () => '\n',
        })
        .trim()}`,
    )
}
