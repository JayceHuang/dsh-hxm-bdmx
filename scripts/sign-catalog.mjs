// Publisher tool for the online model list.
//   node scripts/sign-catalog.mjs init <private-key-file>            create a key pair; prints the public key
//   node scripts/sign-catalog.mjs sign <private-key-file> <in.json> <out.json>
// <in.json> is the plain list ({ schemaVersion: 1, models: [...], links: [...] }); issuedAt is set to now.
// Keep the private key file out of the repo. Losing it means shipping a plugin update with a new public key.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { openEnvelope, readPayload, validModel } from '../src/remote.js'

const rawPublic = key => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
const [cmd, keyFile, input, output] = process.argv.slice(2)

if (cmd === 'init' && keyFile) {
  if (existsSync(keyFile)) throw new Error(`${keyFile} already exists: refusing to overwrite a signing key`)
  const { privateKey } = generateKeyPairSync('ed25519')
  await mkdir(dirname(keyFile), { recursive: true })
  await writeFile(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  console.log(`public key (put it in src/remote.js PUBLIC_KEY): ${rawPublic(privateKey)}`)
} else if (cmd === 'sign' && keyFile && input && output) {
  const key = createPrivateKey(await readFile(keyFile))
  const list = JSON.parse(await readFile(input, 'utf8'))
  const bad = (list.models || []).filter(m => !validModel(m) && !(m?.id && Object.keys(m).every(k => ['id', 'tagline', 'rank', 'tested', 'grade'].includes(k))))
  if (bad.length) throw new Error(`these entries are neither complete models nor wording-only overrides: ${bad.map(m => m?.id).join(', ')}`)
  const payload = Buffer.from(JSON.stringify({ ...list, schemaVersion: 1, issuedAt: new Date().toISOString() }))
  const envelope = JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') })
  const back = readPayload(openEnvelope(envelope, rawPublic(key)))
  await writeFile(output, envelope)
  console.log(`signed ${back.models.length} model(s), ${back.links.length} link(s), issued ${back.issuedAt} -> ${output}`)
} else {
  console.log('usage: sign-catalog.mjs init <key-file> | sign <key-file> <in.json> <out.json>')
  process.exitCode = 1
}
