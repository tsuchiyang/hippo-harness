import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {writeDesktopDocument} from './desktop-settings.ts'
import {parseCredentialsDocument} from '@deepseek-ai/dsh-credentials-local'
import {desktopReference,readDesktopSecret} from '../../../../../packages/credentials/credentials-local/src/windows-secret.ts'
import {desktopHome} from './resource-scheduler.ts'
import {HippoError} from './state.ts'
import {object} from './model-route.ts'
import {wireHash} from './request-contract.ts'

export interface SharedModel {
  grantId?:string
  owner:string
  provider:string
  model:string
  baseURL:string
  api:string
  displayName:string
  credentialRef?:string
  modelOptions:Record<string,unknown>
  headers:Record<string,string>
}

function readTable(path:string):Record<string,SharedModel>{
  try{return JSON.parse(readFileSync(path,'utf8'))}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw error}
}
const keyOf=(provider:string,model:string)=>JSON.stringify([provider,model])
const grants='delegated-model-grants.json',links='delegated-model-links.json'

/** A link authorizes one source reference, destination adapter, endpoint and model. No credential is copied into a target profile. */
export class ModelLinks {
  private desktop:string
  constructor(private home:string,readonly owner:string){this.desktop=desktopHome(home,owner==='legacy'?undefined:owner)}
  private source(owner:string){
    if(owner==='legacy')return this.desktop
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u.test(owner))throw new HippoError('MODEL_SCOPE','模型凭据的工作区标识无效')
    return join(this.desktop,'workspaces',owner)
  }
  grant(route:SharedModel){
    const path=join(this.home,grants),table=readTable(path),key=keyOf(route.provider,route.model),previous=table[key]
    if(previous){
      const {grantId,...existing}=previous
      if(wireHash(JSON.stringify(existing))===wireHash(JSON.stringify(route)))return previous
    }
    const issued={...route,grantId:randomUUID()}
    table[key]=issued;writeDesktopDocument(path,table)
    return issued
  }
  revoke(ref?:string){
    const path=join(this.home,grants),table=readTable(path)
    const keep=Object.entries(table).filter(([,item])=>ref!==undefined&&item.credentialRef!==ref)
    if(keep.length!==Object.keys(table).length)writeDesktopDocument(path,Object.fromEntries(keep))
  }
  get(provider:string,model:string){return readTable(join(this.home,links))[keyOf(provider,model)]}
  validate(value:unknown){
    const v=object(value)
    if(typeof v?.owner!=='string'||typeof v.provider!=='string'||typeof v.model!=='string')throw new HippoError('MODEL_SCOPE','委派缺少来源模型身份')
    const expected=readTable(join(this.source(v.owner),grants))[keyOf(v.provider,v.model)]
    if(!expected||wireHash(JSON.stringify(expected))!==wireHash(JSON.stringify(value)))throw new HippoError('MODEL_SCOPE','模型引用已撤销或来源设置已变化，请重新委派')
    return expected
  }
  adopt(route:SharedModel){
    const path=join(this.home,links),table=readTable(path);table[keyOf(route.provider,route.model)]=route;writeDesktopDocument(path,table)
  }
  async resolve(provider:string,model:string,api:string,url:string,ref:string){
    const route=this.get(provider,model)
    if(!route||route.credentialRef!==ref||route.api!==api||route.baseURL!==url.replace(/\/$/u,'')||!desktopReference(ref))return undefined
    this.validate(route)
    const file=join(this.source(route.owner),'dsh','.credentials.yaml')
    const stored=()=>parseCredentialsDocument(readFileSync(file,'utf8'),file).refs.get(ref)
    const value=stored()
    if(!value?.startsWith('hippo-dpapi-v1:'))throw new HippoError('MODEL_CREDENTIAL_MISSING','来源工作区的受保护凭据已不可用')
    const secret=await readDesktopSecret(value)
    this.validate(route)
    if(stored()!==value)throw new HippoError('MODEL_CREDENTIAL_MISSING','来源工作区的受保护凭据已变化')
    return secret
  }
}
