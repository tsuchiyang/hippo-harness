import {exportArtifact,listArtifacts,resolveArtifact} from './artifact-center.ts'
import {reviewChanges,undoChange} from './change-review.ts'
import type {ComposerInputs} from './composer-input.ts'
import {HippoError,string,taskId,type Store} from './state.ts'
import type {WriteCoordinator} from './write-coordinator.ts'

/** Called only through the authenticated operator Host for the selected workspace. */
export function productWorkOperations(home:string,store:Store,writes:WriteCoordinator,inputs:ComposerInputs|undefined,body:Record<string,unknown>){
  const scope={...(body.taskId!=null?{taskId:taskId(string(body.taskId,'任务编号'))}:{}),
    ...(body.project!=null?{project:string(body.project,'项目',4096)}:{})}
  if(scope.taskId)store.task(scope.taskId)
  switch(body.op){
    case 'trust.list':return store.trust.list()
    case 'trust.save':return store.trust.save(body)
    case 'trust.revoke':return store.trust.revoke(body)
    case 'artifact.list':return listArtifacts(store,scope,typeof body.query==='string'?body.query:'')
    case 'artifact.preview':return resolveArtifact(home,store,inputs,string(body.ref,'成果引用',4096),scope,Number(body.page??1))
    case 'artifact.export':return exportArtifact(home,store,inputs,string(body.ref,'成果引用',4096),scope)
    case 'changes.review':return reviewChanges(home,store,writes,store.task(taskId(string(body.taskId,'任务编号'))))
    case 'changes.undo':return undoChange(home,store,writes,store.task(taskId(string(body.taskId,'任务编号'))),string(body.operation,'操作编号'),body.checkpoint)
    default:throw new HippoError('WORK_OPERATION','未知的工作区操作')
  }
}
