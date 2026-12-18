// Bundle the WorkBuddy plugin: wb/ and the shared src/ into workbuddy/dist/wb.mjs, with the catalog next to it.
// src/ finds its files relative to the bundle (../catalog, ../package.json), so those are copied into workbuddy/.
import { build } from 'esbuild'
import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
const out = new URL('workbuddy/', root)

await rm(new URL('catalog', out), { recursive: true, force: true })
await cp(new URL('catalog', root), new URL('catalog', out), { recursive: true })
await writeFile(new URL('package.json', out), `${JSON.stringify({ name: 'workbuddy-local-model', version: pkg.version, private: true, type: 'module' }, null, 2)}\n`)
for (const f of ['LICENSE', 'NOTICE']) await cp(new URL(f, root), new URL(f, out))

const manifest = JSON.parse(await readFile(new URL('.codebuddy-plugin/plugin.json', out), 'utf8'))
manifest.version = pkg.version
await writeFile(new URL('.codebuddy-plugin/plugin.json', out), `${JSON.stringify(manifest, null, 2)}\n`)

const result = await build({
  entryPoints: [fileURLToPath(new URL('wb/main.js', root))],
  outfile: fileURLToPath(new URL('dist/wb.mjs', out)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  define: { __WB_VERSION__: JSON.stringify(pkg.version) },
  legalComments: 'none',
  metafile: true,
})
const size = Object.values(result.metafile.outputs)[0].bytes
console.log(`workbuddy/dist/wb.mjs ${(size / 1024).toFixed(1)} KB, version ${pkg.version}`)
