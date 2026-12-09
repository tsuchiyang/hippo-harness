/** Optional observer owned by one prepared DeepSeek call. It cannot replace the serializer or SSE translator. */
export interface MessagesObserver {
  readonly signal: AbortSignal
  readonly files: typeof fetch
  begin(): void
  send(url: string, body: string, headers: Record<string,string>, signal: AbortSignal): Promise<Response>
  event(event: Record<string,unknown>): void
  usage(): void
  failure(error: unknown): {code:string;message:string}|undefined
  fail(error: unknown): void
}
export type BindMessagesObserver = (url: string, defaultEffort: string) => MessagesObserver
