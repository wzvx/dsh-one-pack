import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const engine = 'C:/Users/Administrator/Documents/dsh-plugins-filter/undefined/temp/gatepkg/node_modules/@bushizhanghan/dsh-publish-gate/lib/index.js'
try { process.env.GITHUB_TOKEN = execSync('gh auth token', { encoding: 'utf8' }).trim() } catch (e) { console.error('no gh token', e.message) }
const { apply } = await import(pathToFileURL(engine).href)
const reg = []
apply({ get: () => undefined, tools: { register: (t) => reg.push(t) } })
const tool = reg.find((t) => t.name === 'publish_gate_ship')
const args = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const result = await tool.execute({ dir: process.cwd(), ...args })
console.log(JSON.stringify(result, null, 1))
if (!result.ok) process.exit(3)