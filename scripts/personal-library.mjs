import { resolve } from 'node:path';
import { savePersonalBackup, restorePersonalBackup, resumeSyncWrites } from '../personal-maintenance.mjs';

const [action, mode, directory, file, previous, ...extra] = process.argv.slice(2);
if (!['formal', 'development', 'demo'].includes(mode) || !directory || !file || extra.length ||
    !['backup', 'restore', 'resume-sync-after-review'].includes(action) || (action !== 'restore' && previous) ||
    (action === 'resume-sync-after-review' && mode !== 'formal')) {
  console.error('用法：node scripts/personal-library.mjs backup|restore formal|development|demo 资料目录 快照文件 [恢复前的备份文件]');
  console.error('恢复并人工核对全部待确认操作后：node scripts/personal-library.mjs resume-sync-after-review formal 资料目录 资料库ID');
  process.exitCode = 1;
} else {
  try {
    const data = resolve(directory);
    if (action === 'backup') await savePersonalBackup({ mode, data, destination: file });
    else if (action === 'restore') await restorePersonalBackup({ mode, data, source: file, previous });
    else await resumeSyncWrites(data, file);
    console.log('资料库操作完成');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
