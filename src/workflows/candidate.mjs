import { existsSync, readFileSync, mkdirSync, realpathSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, resolve, isAbsolute, relative, sep } from 'node:path';
import { FactoryArtifactStore, contentDigest } from './artifacts.mjs';
import { captureWorkspace, workspacePath } from './workspace.mjs';

export const candidateTool = { name:'factory_submit_workspace',description:'Freeze selected local deliverables, upload resumable immutable chunks, renew your claim and submit for independent review. Works for any task without Git. Give paths of files in your folder, or files with their content when you have no folder of your own. Retry the same submissionId after an uncertain result.',inputSchema:{type:'object',additionalProperties:false,required:['taskId','submissionId','summary'],properties:{taskId:{type:'string'},submissionId:{type:'string'},paths:{type:'array',minItems:1,items:{type:'string'},description:'Files or folders in your work folder to hand in.'},files:{type:'array',minItems:1,maxItems:1000,description:'Instead of paths: the files to hand in, each with a relative path and its text content.',items:{type:'object',additionalProperties:false,required:['path','content'],properties:{path:{type:'string'},content:{type:'string'}}}},summary:{type:'string'},resolvedFindings:{type:'array',items:{type:'string'}}}} };
const INLINE_CHARACTERS = 8_000_000;

/** Files handed in with their content are written to a folder of their own for this submission, then frozen from there. */
function inlineFiles(directory, submissionId, files) {
  if (!Array.isArray(files) || !files.length || files.length > 1000) throw new TypeError('files is a list of 1 to 1000 {path, content}.');
  let size = 0; const names = new Set();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') throw new TypeError('Each file needs its relative path and its text content.');
    if (names.has(file.path)) throw new TypeError(`${file.path} is listed twice.`);
    names.add(file.path); size += file.content.length;
  }
  if (size > INLINE_CHARACTERS) throw new TypeError(`Hand in at most ${INLINE_CHARACTERS} characters this way; write larger work to files and hand in their paths.`);
  const folder = resolve(directory, 'inline', submissionId);
  for (const file of files) workspacePath(folder, file.path);
  // A retry of a submission that was already frozen uses the frozen bytes, so the folder is only written the first time.
  if (!existsSync(resolve(directory, submissionId + '.json'))) {
    rmSync(folder, { recursive: true, force: true });
    for (const file of files) {
      const target = workspacePath(folder, file.path); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      // The folder was empty, so a name that is already there is another listed one in other letters (Windows, macOS).
      try { writeFileSync(target, file.content, { mode: 0o600, flag: 'wx' }); }
      catch (error) { throw error.code === 'EEXIST' ? new TypeError(`${file.path} differs from another listed file only in upper and lower case, which is one file on this system. Rename one of them.`) : error; }
    }
  }
  return { cwd: folder, paths: files.map(file => file.path), digest: contentDigest(files) };
}

/**
 * The board's own files (its database, its store of earlier hand-ins, worker logs, every worker's frozen hand-ins and
 * the gates' runs) often sit inside the shared work folder. They are never part of a hand-in: left out where they
 * are, and only there, so a deliverable's own folder of the same name further down is still handed in.
 */
function boardFiles(cwd,boardPaths){
  const root=realpathSync(cwd);
  const real=path=>{try{return realpathSync(path);}catch{try{return resolve(realpathSync(dirname(path)),basename(path));}catch{return resolve(path);}}};
  return boardPaths.map(path=>relative(root,real(path)).split(sep).join('/')).filter(path=>path&&!path.startsWith('../')&&path!=='..'&&!isAbsolute(path));
}

/** All transport retries retain the original captured bytes and candidate identity. */
export async function submitWorkspaceCandidate({client,cwd,directory,boardPaths=[],taskId,submissionId,paths,files,summary,resolvedFindings=[]}) {
  let inline=null;
  if(files!==undefined){
    if(paths!==undefined)throw new TypeError('Hand in either paths of files in your folder or files with their content, not both.');
    if(!isAbsolute(directory??'')||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(submissionId??''))throw new TypeError('Use absolute private paths and a stable submission identity.');
    inline=inlineFiles(directory,submissionId,files);({cwd,paths}=inline);
  }
  if(paths===undefined)throw new TypeError('Hand in paths (files in your folder) or files (each with its path and content).');
  if(!isAbsolute(cwd??'')||!isAbsolute(directory??'')||!Array.isArray(paths)||!paths.length||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(submissionId??''))throw new TypeError('Use absolute private paths and a stable submission identity.');
  const intent={taskId,submissionId,paths,summary,resolvedFindings,cwd,...(inline?{files:inline.digest}:{})},key=contentDigest(intent);
  mkdirSync(directory,{recursive:true,mode:0o700});const file=resolve(directory,submissionId+'.json');
  const persist=value=>{const fd=openSync(file+'.next','w',0o600);try{writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}renameSync(file+'.next',file);};
  const store=new FactoryArtifactStore(resolve(directory,'objects'));
  let state=existsSync(file)?JSON.parse(readFileSync(file)):null;
  if(state && state.key!==key)throw new Error('Submission identity is already bound to different inputs.');
  const task=await client.task(taskId),text=task.textRevision??0;
  if(state && (state.text??0)!==text)throw new Error(`The text of ${taskId} changed after these files were frozen for ${submissionId}. Check your work against the new text (factory_workflow {action:"get", taskId:"${taskId}"}) and hand in with a new submissionId.`);
  if(!state){const frozen=captureWorkspace(store,cwd,{paths,baseline:task.baseline,rootExclude:boardFiles(cwd,boardPaths)});state={key,text,submission:{submissionId,source:frozen.source,artifacts:frozen.artifacts,summary,resolvedFindings},objects:[...frozen.objects,...frozen.artifacts],uploaded:[]};persist(state);}
  if(state.candidate)return state.candidate;
  if(task.candidate?.id===submissionId){state.candidate=task.candidate;persist(state);return state.candidate;}
  for(const artifact of state.objects){
    if(state.uploaded.includes(artifact.ref))continue;
    const uploaded=await client.upload(store.get(artifact.ref));if(uploaded.ref!==artifact.ref)throw new Error('Candidate upload identity differs.');
    state.uploaded.push(artifact.ref);persist(state);
  }
  // Work sent back by its review is reopened first, so handing in again with a new submissionId just works.
  if(task.status==='revision_required')await client.call('factory_workflow',{action:'revise',taskId});
  await client.call('factory_workflow',{action:'claim',taskId});
  state.candidate=await client.call('factory_workflow',{action:'submit',taskId,input:state.submission});persist(state);return state.candidate;
}
