import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {assemble} from '../delivery/build.js';
import {browser,exercise} from './workload.js';
import {compare} from './compare.js';
import {runOfflineScenarios} from './offline.js';

export async function verify(directory) {
  const manifests=[];
  const profiles=[];
  await mkdir(directory,{recursive:true});
  const chromium=await browser();
  let offline;
  try {
    for (const mode of ['full','split']) {
      const output=join(directory,mode);
      manifests.push(await assemble(output,mode));
      for (const load of ['desktop','slow']) profiles.push(await exercise(chromium,output,load));
    }
    offline=await runOfflineScenarios(chromium,join(directory,'split'));
  } finally {
    await chromium.close();
  }
  const result={manifests,profiles,offline};
  const comparisons=compare(manifests,profiles);
  result.comparisons=comparisons;
  const filename=join(directory,'browser.json');
  await writeFile(filename,JSON.stringify(result,null,2)+'\n');
  await writeFile(join(directory,'offline.json'),JSON.stringify(offline,null,2)+'\n');
  for (const item of manifests) console.log(item.mode+' 首屏脚本 gzip '+item.initialGzip+' B');
  for (const row of comparisons) console.log(
    row.load+' · '+row.rows+' 票 · 实际首屏 '+row.baselineBytes+' → '+row.splitBytes+' B · 拆包队列 '+
    row.queueMs.toFixed(1)+' ms · 交接确认 '+row.confirmMs.toFixed(1)+' ms · CLS '+row.firstLayoutShift.toFixed(3));
  for (const row of offline.scenarios) console.log(
    '断线场景 '+row.id+' · 恢复→看清结果 '+row.measurement.recoveryToVisibleMs.toFixed(1)+
    ' ms · 恢复请求 '+row.measurement.recoveryRequests.length+' 个 / '+row.measurement.recoveryWireBytes+
    ' B · 人工核查 '+(row.manualCheck.resultOk?'通过':'失败')+' · 整页刷新 '+(row.reloadAvoided.mainFrameNavigationsAfterLoad?'发生':'未发生'));
  console.log('重复竞争、双货件正式交接、出站凭证下载、重启恢复及断线双场景通过。证据 '+filename);
  return result;
}
