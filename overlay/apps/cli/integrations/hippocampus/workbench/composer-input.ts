import { stat, realpath } from 'node:fs/promises'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import type { IncomingMessage } from 'node:http'
import { basename, isAbsolute, join } from 'node:path'
import type {} from '@deepseek-ai/dsh-attachment'
import type { AttachmentAdmissionPart, AttachmentId, AttachmentStore, FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { inside } from './composition-files.ts'
import { HippoError, object, string } from './state.ts'

export type ComposerAttachment =
  | { kind: 'folder'; name: string; path: string }
  | { kind: 'file'; name: string; file: FileAttachmentRef }
  | { kind: 'image'; name: string; image: ImageAttachmentRef }
export type HandoffInput = Exclude<ComposerAttachment,{kind:'folder'}>
export const inputRef=(item:HandoffInput)=>item.kind==='file'?item.file:item.image

export interface ComposerGoal { objective: string; maxRounds: number | null }
export interface GoalStatus extends ComposerGoal {
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  rounds: number
  reason?: string
}

const mediaTypes: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
export const attachmentLimit = 16 * 1024 * 1024
const textPreviewLimit = 16 * 1024

export function composerAttachments(value: unknown): ComposerAttachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 6) throw new HippoError('ATTACHMENT_LIMIT', '每条消息最多添加 6 个附件')
  return value.map(item => {
    const row = object(item)
    const name = string(row.name, '附件名称', 255)
    if (row.kind === 'folder' && typeof row.path === 'string' && row.path.length <= 4096 && isAbsolute(row.path) && !row.path.includes('\0')) {
      return { kind: 'folder', name, path: row.path }
    }
    if (row.kind === 'file' || row.kind === 'image') {
      const ref = object(row.kind === 'file' ? row.file : row.image)
      if (typeof ref.attachmentId === 'string' && /^sha256:[a-f0-9]{64}$/u.test(ref.attachmentId)
        && typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 && ref.bytes <= attachmentLimit) {
        const attachmentId = brandString<AttachmentId>(ref.attachmentId)
        if (row.kind === 'file' && ref.name === name && basename(name) === name && !/[/\\]/u.test(name)) return { kind: 'file', name, file: { attachmentId, bytes: ref.bytes, name } }
        if (row.kind === 'image' && typeof ref.width === 'number' && typeof ref.height === 'number'
          && Number.isSafeInteger(ref.width) && Number.isSafeInteger(ref.height) && ref.width > 0 && ref.height > 0) {
          const mediaType = mediaTypes.find(type => type === ref.mediaType)
          if (mediaType) return { kind: 'image', name, image: { attachmentId, mediaType, bytes: ref.bytes, width: ref.width, height: ref.height, name } }
        }
      }
    }
    throw new HippoError('ATTACHMENT_INVALID', '请重新添加无法读取的附件')
  })
}

export function composerGoal(value: unknown): ComposerGoal | undefined {
  if (value === undefined) return
  const row = object(value), maxRounds = row.maxRounds
  if (maxRounds !== null && (typeof maxRounds !== 'number' || !Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 64)) {
    throw new HippoError('GOAL_ROUNDS', '请选择 1 至 64 轮或者不限轮数')
  }
  return { objective: string(row.objective, '持续目标', 1600), maxRounds }
}

export interface ComposerUpload { name: string; mediaType: string; bytes: Buffer<ArrayBuffer> }

/** Read the explicitly selected payload before forwarding it to the owning workspace. */
export async function readComposerUpload(req: IncomingMessage): Promise<ComposerUpload> {
  const encodedName = req.headers['x-hippo-attachment-name'], mediaType = req.headers['content-type']
  if (typeof encodedName !== 'string' || encodedName.length > 3072
    || typeof mediaType !== 'string' || (mediaType !== 'application/octet-stream' && !mediaTypes.some(type => type === mediaType))) {
    throw new HippoError('ATTACHMENT_INVALID', '无法读取附件类型或名称')
  }
  let name: string
  try { name = decodeURIComponent(encodedName) } catch { throw new HippoError('ATTACHMENT_INVALID', '无法读取附件名称') }
  if (!name || name.length > 255 || basename(name) !== name || /[/\\\p{Cc}]/u.test(name)) {
    throw new HippoError('ATTACHMENT_INVALID', '无法读取附件名称')
  }
  if (Number(req.headers['content-length']) > attachmentLimit) throw new HippoError('ATTACHMENT_SIZE', '附件超过 16 MB')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.length
    if (total > attachmentLimit) throw new HippoError('ATTACHMENT_SIZE', '附件超过 16 MB')
    chunks.push(bytes)
  }
  return { name, mediaType, bytes: Buffer.concat(chunks, total) }
}

/** Attachment references resolve only against the current host's attachment store. */
export class ComposerInputs {
  private readonly issuer:Buffer
  constructor(private readonly store: AttachmentStore, home?:string) {
    if(!home){this.issuer=randomBytes(32);return}
    const db=new DatabaseSync(join(home,'workbench.sqlite'))
    try{
      db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS attachment_upload_issuer(id INTEGER PRIMARY KEY CHECK(id=1),key BLOB NOT NULL)')
      db.prepare('INSERT OR IGNORE INTO attachment_upload_issuer(id,key) VALUES(1,?)').run(randomBytes(32))
      const key=db.prepare('SELECT key FROM attachment_upload_issuer WHERE id=1').get()?.key
      if(!(key instanceof Uint8Array)||key.byteLength!==32)throw new HippoError('ATTACHMENT_ISSUER','工作区的附件上传记录无法读取')
      this.issuer=Buffer.from(key)
    }finally{db.close()}
  }

  private proof(item:HandoffInput){
    return createHmac('sha256',this.issuer).update(JSON.stringify(composerAttachments([item])[0])).digest()
  }
  uploaded(value:unknown):HandoffInput {
    const received=object(value),item=composerAttachments([received])[0]
    if(!item||item.kind==='folder'||typeof received.uploadProof!=='string'||!/^[a-f0-9]{64}$/u.test(received.uploadProof)
      ||!timingSafeEqual(Buffer.from(received.uploadProof,'hex'),this.proof(item)))throw new HippoError('ATTACHMENT_SCOPE','请从当前工作区重新选择并上传这个附件')
    return item
  }

  async transfer(item:HandoffInput,signal?:AbortSignal):Promise<ComposerUpload> {
    const ref=inputRef(item),chunks:Buffer[]=[]
    let total=0
    const content=item.kind==='file'?this.store.readFileStream(item.file,signal):[(await this.store.readImage(item.image,signal)).data]
    for await(const chunk of content){
      signal?.throwIfAborted();total+=chunk.byteLength
      if(total>ref.bytes||total>attachmentLimit)throw new HippoError('ATTACHMENT_SIZE','附件大小与固定版本不同')
      chunks.push(Buffer.from(chunk))
    }
    const bytes=Buffer.concat(chunks,total)
    if(total!==ref.bytes||'sha256:'+createHash('sha256').update(bytes).digest('hex')!==ref.attachmentId)
      throw new HippoError('ATTACHMENT_DIGEST','附件与固定版本的内容摘要不同')
    return {name:item.name,mediaType:item.kind==='image'?item.image.mediaType:'application/octet-stream',bytes}
  }

  async markdown(ref: FileAttachmentRef, limit: number): Promise<string> {
    if (ref.bytes > limit) throw new HippoError('MARKDOWN_SIZE', 'Markdown 超出本次交接大小上限')
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of this.store.readFileStream(ref)) {
      total += chunk.byteLength
      if (total > ref.bytes || total > limit) throw new HippoError('MARKDOWN_SIZE', '原文大小与已保存的版本不同')
      chunks.push(Buffer.from(chunk))
    }
    const bytes = Buffer.concat(chunks, total)
    if (total !== ref.bytes || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== ref.attachmentId) {
      throw new HippoError('MARKDOWN_DIGEST', '原文与选中版本的内容摘要不同')
    }
    try { return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes) }
    catch { throw new HippoError('MARKDOWN_ENCODING', '请选择 UTF-8 编码的 Markdown 文件') }
  }

  async save({name, mediaType, bytes}: ComposerUpload): Promise<HandoffInput & {uploadProof:string}> {
    const imageType = mediaTypes.find(type => type === mediaType)
    let item:HandoffInput
    if (imageType) {
      const image = await this.store.saveImage({ data: bytes, mediaType: imageType, name })
      item={kind:'image',name:image.name??name,image}
    }else{
      const file=await this.store.saveFile({data:bytes,name})
      item={kind:'file',name:file.name,file}
    }
    return {...item,uploadProof:this.proof(item).toString('hex')}
  }

  async readFile(ref: FileAttachmentRef, offset: number, signal: AbortSignal) {
    const chunks: Buffer[] = []
    for await (const chunk of this.store.readFileStream(ref, signal)) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    let text: string | undefined
    try { text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes) }
    catch { /* The selected file can contain binary data. */ }
    if (text !== undefined && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text)) {
      let end = Math.min(text.length, offset + 8_000)
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--
      return JSON.stringify({name: ref.name, encoding: 'utf-8', offset, nextOffset: end < text.length ? end : null, data: text.slice(offset, end)})
    }
    const end = Math.min(bytes.length, offset + 6_000)
    return JSON.stringify({name: ref.name, encoding: 'base64', offset, nextOffset: end < bytes.length ? end : null, data: bytes.subarray(offset, end).toString('base64')})
  }

  async admit(items: readonly HandoffInput[]) {
    const content: AttachmentAdmissionPart[] = items.map(item => item.kind === 'image'
      ? {type:'image',attachment:item.image,encodedBytes:item.image.bytes}
      : {type:'file',attachment:item.file})
    try { await this.store.admitPromptContent(content) }
    catch { throw new HippoError('ATTACHMENT_LIMIT', '图片附件已超出当前工作区的发送上限') }
  }

  async check(items: readonly ComposerAttachment[], project: string) {
    const fileText: {name: string; text: string}[] = []
    const files: HandoffInput[] = []
    for (const item of items) {
      if (item.kind === 'folder') {
        try {
          const absolute = await realpath(item.path)
          if (!project || !inside(project, absolute) || !(await stat(absolute)).isDirectory()) throw Error()
          item.path = absolute
        } catch { throw new HippoError('ATTACHMENT_PATH', '请选择当前项目内可读取的文件夹') }
      } else {
        try {
          if (item.kind === 'image') {
            await this.store.readImage(item.image)
          } else {
            const chunks: Buffer[] = []
            for await (const bytes of this.store.readFileStream(item.file)) {
              if (item.file.bytes <= textPreviewLimit) chunks.push(Buffer.from(bytes))
            }
            if (chunks.length) {
              const text = new TextDecoder('utf-8').decode(Buffer.concat(chunks))
              if (text && !/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/u.test(text)) fileText.push({name: item.name, text})
            }
          }
          files.push(item)
        } catch { throw new HippoError('ATTACHMENT_INVALID', '这个附件在当前工作区不可读取，请重新添加') }
      }
    }
    await this.admit(files)
    return fileText
  }
}
