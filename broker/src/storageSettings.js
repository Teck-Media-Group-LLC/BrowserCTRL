import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { browserctrlHome } from './handshake.js';

const keys=['recordings','flows','automations','plugins'];
const fail=(code,message)=>Object.assign(new Error(message),{code});
function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return {};throw fail('STORAGE_CONFIG_INVALID',`Cannot read ${file}: ${error.message}`);}}
export function storagePaths(){
  const home=browserctrlHome(), settings=read(path.join(home,'storage.json'));
  if(!settings || typeof settings!=='object' || Array.isArray(settings) || Object.entries(settings).some(([key,value])=>!keys.includes(key)||typeof value!=='string'||!path.isAbsolute(value)||value.includes('\0')))throw fail('STORAGE_CONFIG_INVALID','Storage settings must contain absolute folder paths.');
  const legacy=read(path.join(home,'config.json'));
  return {recordings:settings.recordings || path.join(home,'recordings'),flows:settings.flows || legacy.flowsDir || path.join(home,'flows'),automations:settings.automations || path.join(home,'automation-runs'),plugins:settings.plugins || path.join(home,'site-plugins')};
}
function normalize(value){
  if(typeof value!=='string'||!path.isAbsolute(value)||value.includes('\0'))throw fail('INVALID_STORAGE_PATH','Choose an absolute folder path.');
  const result=path.resolve(value);
  if(result===path.parse(result).root || result===os.homedir() || result===browserctrlHome())throw fail('INVALID_STORAGE_PATH','Choose a dedicated subfolder, not a filesystem, home, or BrowserCTRL root.');
  let existing=result;
  while(!fs.existsSync(existing)){const parent=path.dirname(existing);if(parent===existing)break;existing=parent;}
  if(!fs.statSync(existing).isDirectory())throw fail('INVALID_STORAGE_PATH','Storage must be a folder.');
  fs.accessSync(existing,fs.constants.W_OK);
  const canonical=path.join(fs.realpathSync(existing),path.relative(existing,result));
  const forbiddenRoots=[path.parse(canonical).root,os.homedir(),browserctrlHome()].map(p=>fs.existsSync(p)?fs.realpathSync(p):path.resolve(p));
  if(forbiddenRoots.includes(canonical))throw fail('INVALID_STORAGE_PATH','Choose a dedicated subfolder, not a filesystem, home, or BrowserCTRL root.');
  return canonical;
}
function writeJSON(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const temp=`${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600,flag:'wx'});
  fs.renameSync(temp,file);
}
const recordId=id=>{if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw fail('INVALID_RECORDING_ID','Invalid recording ID.');return id;};
export class StorageManager {
  constructor(){this.paths=storagePaths();}
  status(){const configured=storagePaths();return {success:true,effective:this.paths,configured,restartRequired:keys.some(k=>configured[k]!==this.paths[k]),note:'Location changes apply after broker restart. Existing files are not moved. Browser recordings retain a local cache; completed recordings are archived to the configured folder.'};}
  async op(operation,args={}){
    if(operation==='status')return this.status();
    if(operation==='configure'){
      if(args.confirmSensitive!==true)throw fail('CONFIRMATION_REQUIRED','Changing storage locations requires explicit confirmation.');
      if(!args.paths||typeof args.paths!=='object'||Array.isArray(args.paths)||!Object.keys(args.paths).length||Object.keys(args.paths).some(k=>!keys.includes(k)))throw fail('INVALID_STORAGE_PATH','Supply recordings, flows, automations and/or plugins paths.');
      const next={...storagePaths()};
      for(const [key,value] of Object.entries(args.paths))next[key]=normalize(value);
      const normalized=keys.map(k=>normalize(next[k]));
      for(let i=0;i<normalized.length;i++)for(let j=i+1;j<normalized.length;j++){
        const relative=path.relative(normalized[i],normalized[j]), reverse=path.relative(normalized[j],normalized[i]);
        if(!relative || (!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative)) || (!reverse.startsWith('..'+path.sep)&&reverse!=='..'&&!path.isAbsolute(reverse)))throw fail('OVERLAPPING_STORAGE_PATHS','Choose separate, non-nested folders for recordings, flows, automations and plugins.');
      }
      writeJSON(path.join(browserctrlHome(),'storage.json'),next);return this.status();
    }
    const dir=this.paths.recordings;
    if(operation==='list-recordings'){
      const recordings=[];
      if(fs.existsSync(dir))for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.recording.json'))){
        try{const record=read(path.join(dir,file));recordings.push({id:record.id,name:record.name,startedAt:record.startedAt,stoppedAt:record.stoppedAt,events:record.events?.length||0,bytes:fs.statSync(path.join(dir,file)).size});}catch{/* Ignore invalid files; never execute their content. */}
      }
      return {success:true,directory:dir,recordings};
    }
    if(operation==='archive-recording'){
      const record=args.recording;recordId(record?.id);
      if(!record.stoppedAt || !Array.isArray(record.events))throw fail('INVALID_RECORDING','Only completed recordings can be archived.');
      if(Buffer.byteLength(JSON.stringify(record))>24*1024*1024)throw fail('RECORDING_TOO_LARGE','Recording exceeds the 24 MB archive limit.');
      const file=path.join(dir,`${record.id}.recording.json`);
      if(fs.existsSync(file)){
        if(JSON.stringify(read(file))!==JSON.stringify(record))throw fail('RECORDING_EXISTS','An archive with this ID already exists and differs; it was not overwritten.');
      }else writeJSON(file,record);
      return {success:true,recordingId:record.id,path:file};
    }
    if(['get-recording','trash-recording'].includes(operation)){
      const file=path.join(dir,`${recordId(args.recordingId)}.recording.json`);
      if(!fs.existsSync(file))throw fail('RECORDING_NOT_FOUND','Archived recording not found.');
      if(operation==='get-recording')return {success:true,recording:read(file)};
      if(args.confirmSensitive!==true)throw fail('CONFIRMATION_REQUIRED','Moving an archive to trash requires confirmation.');
      const trash=path.join(dir,'.trash');fs.mkdirSync(trash,{recursive:true,mode:0o700});
      const destination=path.join(trash,`${Date.now()}-${randomUUID()}-${path.basename(file)}`);fs.renameSync(file,destination);
      return {success:true,trashed:args.recordingId,recoverablePath:destination,note:'Browser-local copies are unchanged.'};
    }
    throw fail('UNKNOWN_STORAGE_OPERATION','Unknown storage operation.');
  }
}
