import { object } from './state.ts'

export interface MessagesTariff {
  endpoint: string
  count: 'exact' | 'upper-bound'
  evidence: string
  auxiliary: 'unbilled'
  cacheWrite: number
}
export interface ModelPrice {
  messages?: MessagesTariff
  longContext?: {aboveInput:number; rates:Partial<Record<RateKey,number>>}
  input?: number
  cache?: number
  output?: number
  context?: number
  maxOutput?: number
  cacheWrite30m?: number
  cacheWrite12h?: number
}

export const responsesRateFields = [
  ['input', '输入价格'],
  ['cache', '缓存读取价格'],
  ['output', '输出价格'],
  ['cacheWrite30m', '30 分钟缓存写入价格'],
  ['cacheWrite12h', '12 小时缓存写入价格'],
] as const

type RateKey = typeof responsesRateFields[number][0]
const rateKeys = responsesRateFields.map(([key]) => key)
const limitKeys = ['context','maxOutput'] as const
export type TokenRates = Required<Pick<ModelPrice,'input'|'cache'|'output'>>
export type AdvertisedModelOptions = Omit<ModelPrice,'messages'>

function validRate(value: unknown): value is number {
  return typeof value==='number' && Number.isFinite(value) && value>=0 && value<=10000
}
function validLimit(value: unknown): value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=1 && value<=10000000
}

/** Catalog fields are optional. A malformed field contributes no value. */
export function advertisedModelOptions(value: unknown): AdvertisedModelOptions {
  if(!value || typeof value!=='object' || Array.isArray(value))return {}
  const row=object(value), out:AdvertisedModelOptions={}
  for(const key of rateKeys)if(validRate(row[key]))out[key]=row[key]
  for(const key of limitKeys)if(validLimit(row[key]))out[key]=row[key]
  return out
}

/** Explicit price overrides win. Limit overrides may be more conservative than the provider. */
export function effectiveModelPrice(advertised?: AdvertisedModelOptions, manual?: ModelPrice): ModelPrice {
  const price={...advertised,...manual}
  if(advertised?.longContext && manual && !manual.longContext){
    const rates={...advertised.longContext.rates}
    for(const key of rateKeys)if(manual[key]!==undefined && manual[key]!==advertised[key])delete rates[key]
    if(Object.keys(rates).length)price.longContext={aboveInput:advertised.longContext.aboveInput,rates}
    else delete price.longContext
  }
  for(const key of limitKeys){
    const provided=advertised?.[key], configured=manual?.[key]
    if(provided!==undefined && configured!==undefined)price[key]=Math.min(provided,configured)
  }
  return price
}

// Standard processing on the global OpenAI Responses endpoint, verified 2026-12-02.
// https://developers.openai.com/api/docs/models/gpt-6-luna
// https://developers.openai.com/api/docs/pricing
export function lunaStandardOptions(reported?:AdvertisedModelOptions):AdvertisedModelOptions {
  const price={context:1_050_000,maxOutput:128_000,input:0.10,cache:0.01,output:0.50,cacheWrite30m:0.125,cacheWrite12h:0.25,...reported}
  const rates:Partial<Record<RateKey,number>>={}
  for(const key of rateKeys)rates[key]=price[key]*(key==='output'?1.5:2)
  return {...price,longContext:{aboveInput:272_000,rates}}
}

function ratesForInput(price:ModelPrice,input:number):ModelPrice {
  return price.longContext && input>price.longContext.aboveInput ? {...price,...price.longContext.rates} : price
}

export function missingResponsesRates(price?:ModelPrice) {
  return responsesRateFields.filter(([key])=>price?.[key]===undefined).map(([,label])=>label)
}

export function hasTokenRates(price?:ModelPrice) {
  return rateKeys.some(key=>price?.[key]!==undefined) || price?.messages!==undefined
}

export function baseTokenRates(price?:ModelPrice): TokenRates | undefined {
  const {input,cache,output}=price??{}
  if(input===undefined || cache===undefined || output===undefined)return undefined
  return {input,cache,output}
}

export function priceTable(value: unknown): Record<string,ModelPrice> {
  const rows=Object.entries(object(value))
  if(rows.length>500) throw Error('模型价格表过大')
  const table:Record<string,ModelPrice>=Object.create(null)
  for(const [id,row] of rows) {
    if(!id||id.length>300||['__proto__','prototype','constructor'].includes(id))throw Error('模型标识无效')
    const p=object(row)
    const settings:ModelPrice={}
    for(const key of rateKeys) {
      const rate=p[key]
      if(rate==null)continue
      if(!validRate(rate))throw Error('每百万 token 的价格须为非负数')
      settings[key]=rate
    }
    for(const key of limitKeys){
      const n=p[key]
      if(n==null)continue
      if(!validLimit(n))throw Error('请填写提供方公布的 token 上限')
      settings[key]=n
    }
    let messages:MessagesTariff|undefined
    if(p.messages!==undefined){
      const m=object(p.messages),url=new URL(String(m.endpoint))
      if(!id.startsWith('dsh:')||url.href!==m.endpoint||url.username||url.password||url.search||url.hash||
        !url.pathname.endsWith('/messages')||!(url.protocol==='https:'||url.protocol==='http:'&&url.hostname==='127.0.0.1')||
        m.auxiliary!=='unbilled'||!['exact','upper-bound'].includes(String(m.count))||typeof m.evidence!=='string'||!m.evidence.trim()||m.evidence.length>512||
        typeof m.cacheWrite!=='number'||!Number.isFinite(m.cacheWrite)||m.cacheWrite<0||m.cacheWrite>10000)
        throw Error('请配置同一部署的 Messages 地址、可信计数依据及缓存写入价格')
      messages={endpoint:url.href,count:m.count as MessagesTariff['count'],evidence:m.evidence,auxiliary:'unbilled',cacheWrite:m.cacheWrite}
    }
    if(messages)settings.messages=messages
    if(Object.keys(settings).length)table[id]=settings
  }
  return table
}

/** Tokens already counted for this request. Cache categories are disjoint on the certified Responses route. */
export function requestMaximum(p:ModelPrice,input:number,outputLimit:number,requireCacheWrite=true) {
  p=ratesForInput(p,input)
  const rates=baseTokenRates(p)
  if(!rates || requireCacheWrite && !p.messages && (p.cacheWrite30m===undefined || p.cacheWrite12h===undefined))return undefined
  const highestInput=Math.max(rates.input,rates.cache,p.cacheWrite30m??0,p.cacheWrite12h??0,p.messages?.cacheWrite??0)
  const maximum=Math.ceil((input*highestInput+outputLimit*rates.output)*1000)
  return Number.isSafeInteger(maximum)?maximum:undefined
}
type BucketedUsage=Pick<import('./request-contract.ts').UsageReceipt,'input'|'output'|'cached'|'cacheWriteTokens'|'cacheWrite30m'|'cacheWrite12h'>

function decimalBucketCost(groups:[number,number|undefined][]) {
  let units=0n,scale=0
  for(const [tokens,rate] of groups){
    if(!tokens||rate===undefined)continue
    const [mantissa,exponent]=String(rate).split('e')
    const [integer,fraction='']=mantissa!.split('.')
    const places=fraction.length-Number(exponent??0)-3
    if(places>scale){units*=10n**BigInt(places-scale);scale=places}
    units+=BigInt(tokens)*BigInt(integer+fraction)*10n**BigInt(scale-places)
  }
  const divisor=10n**BigInt(scale)
  return Number((units+divisor-1n)/divisor)
}

/** Price a single physical request. Input includes all cache buckets and output includes reasoning.
 * @param p USD per million tokens for the selected deployment.
 * @param usage Disjoint token counts. A Messages tariff prices all writes at its single rate.
 * @returns Nano-USD rounded up once, or undefined for an inconsistent or unpriced request.
 */
export function estimateBucketedNano(p:ModelPrice,usage:BucketedUsage):number|undefined {
  const {input,output,cached=0,cacheWrite30m=0,cacheWrite12h=0}=usage
  p=ratesForInput(p,input)
  const split=cacheWrite30m+cacheWrite12h, writes=usage.cacheWriteTokens??split
  if(![input,output,cached,writes,cacheWrite30m,cacheWrite12h].every(n=>Number.isSafeInteger(n)&&n>=0) ||
      cached+writes>input || (p.messages ? split!==0&&split!==writes : split!==writes))return undefined
  const groups:[number,number|undefined][]=[[input-cached-writes,p.input],[cached,p.cache],[output,p.output]]
  if(p.messages)groups.push([writes,p.messages.cacheWrite])
  else groups.push([cacheWrite30m,p.cacheWrite30m],[cacheWrite12h,p.cacheWrite12h])
  let nano=0,integral=true
  for(const [tokens,rate] of groups){
    if(tokens===0)continue
    if(!validRate(rate))return undefined
    const perToken=rate*1000
    integral&&=Number.isSafeInteger(perToken)&&perToken/1000===rate
    nano+=tokens*perToken
  }
  const estimated=integral?nano:decimalBucketCost(groups)
  return Number.isSafeInteger(estimated)?estimated:undefined
}

/** Apply the receipt evidence requirements of the certified deployment before pricing. */
export function requestEstimate(p:ModelPrice,receipt:import('./request-contract.ts').UsageReceipt) {
  if(p.messages&&(receipt.cached===undefined||receipt.cacheWriteTokens===undefined))return undefined
  return estimateBucketedNano(p,receipt)
}

/** A legacy reservation uses configured token limits. */
export function maximumNano(p:ModelPrice) {
  if(p.context===undefined || p.maxOutput===undefined)return undefined
  return requestMaximum(p,p.context,p.maxOutput,false)
}
export function usageNano(p:TokenRates,input:number,output:number,cached=0) {
  const hit=Math.min(cached,input)
  return Math.ceil((input-hit)*(p.input*1000)+hit*(p.cache*1000)+output*(p.output*1000))
}
