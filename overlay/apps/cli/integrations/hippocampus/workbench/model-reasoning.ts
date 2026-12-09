/** Saved OpenAI /models returns IDs only. These are Responses capabilities from the
 * official model pages and the API deployment checklist. Unknown IDs stay on provider defaults.
 * https://developers.openai.com/api/docs/guides/deployment-checklist
 * https://developers.openai.com/api/docs/models
 */
const standard = ['low', 'medium', 'high']
const extended = [...standard, 'xhigh', 'max']
const fifthPro = ['medium', 'high', 'xhigh']
const profiles: Record<string,string[]> = {
  'gpt-6.2-astra': extended, 'gpt-6.2-sol': extended, 'gpt-6.1-sol': extended,
  'gpt-6.1-terra': ['none', ...extended], 'gpt-6-sol': ['none', ...extended],
  'gpt-6-luna': ['none', ...extended], 'gpt-6-astra': extended,
  'gpt-5.6': ['none', ...extended], 'gpt-5.6-sol': ['none', ...extended],
  'gpt-5.6-luna': ['none', ...extended], 'gpt-5.6-terra': ['none', ...extended],
  'gpt-5.5': ['none', ...standard, 'xhigh'], 'gpt-5.4': ['none', ...standard, 'xhigh'],
  'gpt-5.4-mini': ['none', ...standard, 'xhigh'], 'gpt-5.4-nano': ['none', ...standard, 'xhigh'],
  'gpt-5.5-pro': fifthPro, 'gpt-5.4-pro': fifthPro, 'gpt-5.3-codex': [...standard, 'xhigh'],
  'gpt-5.2': ['none', ...standard, 'xhigh'], 'gpt-5.2-pro': fifthPro, 'gpt-5.1': ['none', ...standard],
  'gpt-5': ['minimal', ...standard], 'gpt-5-mini': ['minimal', ...standard], 'gpt-5-nano': ['minimal', ...standard], 'gpt-5-pro': ['high'],
}
export function cloudEfforts(id:string): string[] {
  return profiles[id.replace(/-\d{4}-\d{2}-\d{2}$/u,'')] ?? []
}
export function effortId(value:unknown): value is string {
  return typeof value==='string' && /^[a-zA-Z0-9][\w.-]{0,63}$/u.test(value)
}
