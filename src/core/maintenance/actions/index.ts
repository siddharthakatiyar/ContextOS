import help from './help.js';
import status from './status.js';
import taskList from './task-list.js';
import taskRollback from './task-rollback.js';
import taskPromote from './task-promote.js';
import verify from './verify.js';
import verifyApply from './verify-apply.js';
import doctor from './doctor.js';
import backupCreate from './backup-create.js';
import backupList from './backup-list.js';
import backupVerify from './backup-verify.js';
import backupRestorePreview from './backup-restore-preview.js';
import infraList from './infra-list.js';
import infraImport from './infra-import.js';
import exportKnowledge from './export-knowledge.js';
import updateCheck from './update-check.js';
import groupAssign from './group-assign.js';

export const maintenanceActions = [
  help,
  status,
  taskList,
  taskRollback,
  taskPromote,
  verify,
  verifyApply,
  doctor,
  backupCreate,
  backupList,
  backupVerify,
  backupRestorePreview,
  infraList,
  infraImport,
  exportKnowledge,
  updateCheck,
  groupAssign
] as const;
