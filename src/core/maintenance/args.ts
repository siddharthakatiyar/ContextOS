import { z } from 'zod';

export function maintenanceArgs(actionArgs: z.ZodRawShape = {}) {
  return z.strictObject({
    author: z.string().optional(),
    task_id: z.string().optional(),
    model: z.string().optional(),
    ...actionArgs
  });
}

export const limitArg = z.number().int().nonnegative().optional();
export const paginationArgs = {
  limit: z.number().int().optional(),
  offset: z.number().int().optional()
};
export const backupIdArg = z
  .string()
  .regex(/^[^/\\]+$/, 'Use a backup ID from backup_list, or latest.')
  .optional();
