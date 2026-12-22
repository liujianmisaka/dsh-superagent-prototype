import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto'
import { dirname } from 'node:path'
import { CredentialStore } from '../../shared/credential-store.ts'
import type { Header } from './headers.ts'

export type Sealed = {id:string; fields:Header[]; data:string}
type Destination = {id:string;owner:string;url:string}
const context = (dest:Destination,fields:Header[])=>Buffer.from(JSON.stringify([dest.id,dest.owner,dest.url,fields]))

/** Each replacement gets its own key so a failed catalog write cannot corrupt the live credentials. */
export class Vault {
  private store?: CredentialStore
  private memory = new Map<string,string>()
  constructor(database:string) {
    if (database!==':memory:') this.store = new CredentialStore(dirname(database),'mcp')
  }
  async seal(dest:Destination,rows:Header[]):Promise<Sealed> {
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const id = randomUUID()
    const fields = rows.map(({name,bearer}):Header=>({name,bearer,source:'keep',value:''}))
    const cipher = createCipheriv('aes-256-gcm',key,nonce)
    cipher.setAAD(context(dest,fields))
    const data = Buffer.concat([nonce,cipher.update(JSON.stringify(rows.map(r=>r.value))),cipher.final(),cipher.getAuthTag()]).toString('base64')
    if (this.store) await this.store.put(id,key.toString('base64'))
    else this.memory.set(id,key.toString('base64'))
    return {id,fields,data}
  }
  async open(dest:Destination,box:Sealed):Promise<Header[]> {
    const key = this.store ? await this.store.get(box.id) : this.memory.get(box.id)
    if (!key) throw Error('无法读取凭据，请重新填写')
    const data = Buffer.from(box.data,'base64')
    const decipher = createDecipheriv('aes-256-gcm',Buffer.from(key,'base64'),data.subarray(0,12))
    decipher.setAAD(context(dest,box.fields))
    decipher.setAuthTag(data.subarray(-16))
    const values = JSON.parse(Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]).toString('utf8'))
    return box.fields.map((field,i)=>({...field,value:values[i],source:'secret'}))
  }
  async remove(box:Sealed) {
    if (this.store) await this.store.remove(box.id)
    else this.memory.delete(box.id)
  }
}
