/** Durations for one Host opening attempt. A skipped phase and a sub-millisecond phase remain distinct. */
export class WindowOpenTiming {
  readonly durations = {
    handoffPythonMs: null, dshCreateMs: null, hostFlushMs: null,
    learningCapsMs: null, cognitivePythonMs: null, verifyAndActivateMs: null,
  } as Record<'handoffPythonMs'|'dshCreateMs'|'hostFlushMs'|'learningCapsMs'|'cognitivePythonMs'|'verifyAndActivateMs',number|null>
  blocked = false
  private readonly started = performance.now()
  private phase:{key:keyof WindowOpenTiming['durations']; at:number}|undefined
  private finished = false
  constructor(private readonly emit:(data:Record<string,unknown>)=>void,
    private readonly drain?:{ms:number;revokedAt:number}) {}
  begin(key:keyof WindowOpenTiming['durations']) {
    this.end()
    this.phase={key,at:performance.now()}
  }
  end() {
    if(this.phase)this.durations[this.phase.key]=Math.round(performance.now()-this.phase.at)
    this.phase=undefined
  }
  finish(activated:boolean) {
    if(this.finished)return
    this.finished=true
    this.end()
    const at=performance.now()
    this.emit({schemaVersion:1,outcome:activated?'activated':this.blocked?'blocked':'abandoned',
      ...this.durations,drainMs:this.drain?.ms??null,totalOpenMs:Math.round(at-this.started),
      rotationElapsedMs:this.drain?Math.round(at-this.drain.revokedAt):null})
  }
}
