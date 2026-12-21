import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { covers, writePath } from '../workflow.ts'

/** Only for an isolated workflow checkout with all other write tools disabled. */
export function writeScoped(root:string, scope:string[], file:string, content:string|null) {
  const parts = writePath.parse(file).split('/')
  if (file==='*' || !scope.some(base=>covers(base,file)) ||
    parts.some(p=>/^((con|prn|aux|nul|com\d|lpt\d)(\.|$)|git~\d+$|\.git(attributes|modules)?)$/i.test(p)))
    throw new Error('Outside authorized file scope')
  let path = root
  for (const part of parts.slice(0,-1)) {
    path = join(path,part)
    const stat = lstatSync(path,{throwIfNoEntry:false})
    if (!stat) mkdirSync(path)
    else if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Expected a real directory')
  }
  path = join(root,file)
  const stat = lstatSync(path,{throwIfNoEntry:false})
  if (stat && (!stat.isFile() || stat.nlink!==1 || stat.isSymbolicLink())) throw new Error('Expected a regular file')
  if (content===null) unlinkSync(path)
  else writeFileSync(path,content,{flag:stat?'w':'wx'})
}
