import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
export default defineConfig([
  { entry: { index: 'packages/dsh-skill-manager/src/index.ts' }, outDir: 'packages/dsh-skill-manager/lib', format: 'esm', fixedExtension: false,
    platform: 'node', target: 'es2024', dts: true, clean: true, deps: { alwaysBundle: ['yaml', 'zod'] } },
  { entry: { client: 'packages/dsh-skill-manager/src/client.tsx' }, outDir: 'packages/dsh-skill-manager/lib', format: 'cjs',
    platform: 'browser', dts: false, clean: false, plugins: [raw], deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-skill-manager", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
  { entry: { index: 'packages/dsh-mcp-manager/src/index.ts' }, outDir: 'packages/dsh-mcp-manager/lib', format: 'esm', fixedExtension: false,
    // The JSONC UMD entry calls require dynamically, so bundle its static ESM entry instead.
    alias: { 'jsonc-parser': resolve(dirname(fileURLToPath(import.meta.resolve('jsonc-parser/package.json'))), 'lib/esm/main.js') },
    platform: 'node', target: 'es2024', dts: true, clean: true, deps: { alwaysBundle: ['zod', 'jsonc-parser', 'smol-toml'], neverBundle: [/^@deepseek-ai\//] } },
  { entry: { client: 'packages/dsh-mcp-manager/src/client.tsx' }, outDir: 'packages/dsh-mcp-manager/lib', format: 'cjs',
    platform: 'browser', dts: false, clean: false, plugins: [raw], deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-mcp-manager", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
  { entry: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: true, deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile'] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, clean: false, plugins: [raw],
    alias: { yaml: resolve(dirname(fileURLToPath(import.meta.resolve('yaml/package.json'))), 'browser/index.js') },
    deps: { alwaysBundle: ['yaml', 'marked', 'dompurify', 'highlight.js'], neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
])
