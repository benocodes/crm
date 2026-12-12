// The build of `@vibase/automation` ([[DX991]] D13), as `buildSdk` builds the SDK: the package's own pinned TypeScript compiles the import closure of `src/index.ts` into `<outDir>/dist/`.
// `@vibase/sdk` is mapped to the SDK's built declarations (`sdkDistDir`, from `buildSdk`) so the SDK's source is never emitted into this package, and its import stays a bare specifier in the output.
// `cloudflare:*` are Cloudflare's own runtime modules, typed by `@cloudflare/workers-types` and left as imports.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ReleaseRefusal } from './errors.js'

const AUTOMATION = fileURLToPath(new URL('../../automation/', import.meta.url))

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
export async function buildAutomation(o: { outDir: string; sdkDistDir: string }): Promise<void> {
  const ts = createRequire(join(AUTOMATION, 'package.json'))('typescript') as PackageTypeScript
  const program = ts.createProgram({
    rootNames: [join(AUTOMATION, 'src', 'index.ts')],
    options: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      types: ['@cloudflare/workers-types'],
      typeRoots: [join(AUTOMATION, 'node_modules', '@types'), join(AUTOMATION, 'node_modules')],
      baseUrl: AUTOMATION,
      paths: { '@vibase/sdk': [join(o.sdkDistDir, 'index.d.ts')] },
      strict: true,
      skipLibCheck: true,
      declaration: true,
      sourceMap: false,
      declarationMap: false,
      rootDir: join(AUTOMATION, 'src'),
      outDir: join(o.outDir, 'dist'),
    },
  })
  const result = program.emit()
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics]
  if (result.emitSkipped || diagnostics.length > 0)
    throw new ReleaseRefusal(
      `@vibase/automation does not build: ${ts
        .formatDiagnostics(diagnostics, {
          getCanonicalFileName: (f: string) => f,
          getCurrentDirectory: () => AUTOMATION,
          getNewLine: () => '\n',
        })
        .trim()}`,
    )
}
