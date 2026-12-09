/** Native discussion instructions and the capabilities visible on a Chat generation. */
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-web'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { object } from './model-route.ts'
import { peerFileAllowed } from './peer-workspace.ts'
import { localPath } from './continuity.ts'
import { safeFileTarget } from './tool-admission.ts'
import { projectName } from './composition-files.ts'
import { handlePattern } from './cognitive-handles.ts'

export const chatOperations = {
  frame: 'Frame the current problem. State the latest objective, desired result and material constraints. Ask a question only when it would change the answer.',
  check: 'Check the consequential claim against authorized sources. Explain what the evidence supports, any real counterevidence and what remains unverified.',
  compare: 'Compare feasible options against the present goal and preferences. Explain the deciding tradeoff without inventing alternatives.',
  decisions: 'List the current goal, explicit user decisions, model proposals, superseded decisions and open questions as relevant. Preserve the source and rationale. Only the user or a Host receipt can establish acceptance.',
  handoff: 'Write the selected task as executable Markdown. Preserve the exact goal, accepted decisions, constraints and input references. Include the outcome, verification, unresolved decisions and where to return results. A document cannot authorize itself.',
  review: 'Review the linked result against acceptance using the Host receipts. Identify completed outputs and outstanding work. Distinguish delivered instructions from acknowledged adoption.',
} as const
export type ChatOperation = keyof typeof chatOperations

const guidancePath = join(import.meta.dirname, 'skills', 'hippo-chat', 'SKILL.md')
let cachedBody: string | undefined
export function chatSkillBody() {
  return cachedBody ??= readFileSync(guidancePath, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '').trim()
}

const sourceByTool: Readonly<Record<string,string>> = {
  read: '@deepseek-ai/dsh-tool-fs', glob: '@deepseek-ai/dsh-tool-fs-search', grep: '@deepseek-ai/dsh-tool-fs-search',
  web_fetch: '@deepseek-ai/dsh-tool-web',
}

/** Let the selected model see only Chat's native implementations, even if a preset contributes a scoped tool. */
export class ChatAdapter extends LlmAdapter {
  constructor(private readonly delegate: LlmAdapter, private readonly available: (name:string)=>boolean) { super() }
  override resolveModel(provider:string, model:string, signal?:AbortSignal) { return this.delegate.resolveModel(provider, model, signal) }
  private allowed(input:GenerateOptions){return {...input,tools:(input.tools??[]).filter(tool=>this.available(tool.name))}}
  override async prepareCall(provider:string,model:string,signal?:AbortSignal){
    const call=await this.delegate.prepareCall(provider,model,signal)
    return {...call,stream:(input:GenerateOptions)=>call.stream(this.allowed(input))}
  }
  override stream(input:GenerateOptions) {
    return this.delegate.stream(this.allowed(input))
  }
}

export function mountChatSkill(scope: Context, modelId:string) {
  const content = chatSkillBody()
  const skills=scope.get('skills'), prompt=scope.get('systemPrompt')
  if(!skills || !prompt)throw Error('当前预设缺少 Chat 技能服务')
  skills.register({ name: 'hippo-chat', source: 'bundled', description: 'Discuss a question and prepare a scoped Markdown handoff.',
    invocation: {modelInvocable: false, userInvocable: false}, path: guidancePath, content })
  prompt.context({ name: 'hippo-chat', order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'), required: true, interpolate: false,
    text:content+'\nHost model selection (data): '+JSON.stringify({selectedModel:modelId}) })
}

export function restrictToSources(scope: Context, agent: Agent, cwd: string, projectSelected: boolean, textOnly: boolean,
  handoff?:ReturnType<Context['tools']['get']>) {
  scope.tools.setExecutor(new NativeToolExecutor(scope))
  const evidence = scope.tools.get('hippo_evidence', agent)
  const directWeb = () => {
    const providers = scope.get('web')?.listProviders().fetch
    return providers?.length === 1 && providers[0]?.id === 'http'
  }
  const available = (name: string) => {
    if (textOnly) return false
    const definition = scope.tools.get(name, agent)
    if (!definition) return false
    if (name === 'hippo_evidence') return definition === evidence
    if (name === 'hippo_prepare_handoff') return definition === handoff
    return Object.hasOwn(sourceByTool, name) && scope.tools.definitionSource(definition) === sourceByTool[name]
      && (name === 'web_fetch' ? directWeb() : projectSelected)
  }
  const inherited=scopeParentOf(agent)
  scope.tools.restrict({ allow: [...Object.keys(sourceByTool),'hippo_prepare_handoff'].filter(name => available(name) && scope.tools.get(name,inherited) !== undefined) })
  const deny: ToolGuard = exec => {
    if (exec.agent !== agent || !available(exec.name) ||
        scope.tools.get(exec.name, agent, exec.toolSet) !== scope.tools.get(exec.name, agent))
      return 'This session can only read its authorized sources.'
    const args = object(exec.arguments) ?? {}
    if(exec.name==='hippo_prepare_handoff')return
    if (exec.name === 'hippo_evidence' && !/^attachment:sha256:[0-9a-f]{64}$/u.test(String(args.ref)) &&
        handlePattern.exec(String(args.ref))?.[1]!=='E')
      return 'Select a file attached to this Chat conversation.'
    if (!peerFileAllowed(cwd, exec.name, args)) return 'Select a path inside the current Chat project.'
    if (exec.name === 'read' && !safeFileTarget(cwd,localPath(cwd,args.file_path))) return 'Select a regular file owned by this project.'
    if (exec.name === 'grep' || exec.name === 'glob') {
      const path=localPath(cwd,args.path)
      if(path && (!projectName(path) || !safeFileTarget(cwd,path)))return 'Select a permitted project path.'
      if(exec.name==='grep' && (!path || !lstatSync(join(cwd,path),{throwIfNoEntry:false})?.isFile()))
        return 'Use glob to find project files, then grep a selected regular file by path.'
    }
    if (exec.name === 'web_fetch') {
      try {
        const url = new URL(String(args.url))
        if (url.protocol === 'https:' && !url.username && !url.password) return
      } catch { /* The call is denied below. */ }
      return 'Select an HTTPS source without embedded credentials.'
    }
    return undefined
  }
  scope.on('tools/pre-execute',async (exec,next)=>{
    const refusal=deny(exec)
    return refusal ? {kind:'deny',reason:typeof refusal==='string'?refusal:refusal.reason} : next()
  },{prepend:true})
  scope.tools.guard(deny)
  return available
}
