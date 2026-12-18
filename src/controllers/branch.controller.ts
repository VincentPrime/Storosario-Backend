import * as svc from '../services/branch.service';
import { asyncHandler, send } from '../utils/asyncHandler';

export const list = asyncHandler(async (_req, res) => send(res, svc.listBranches()));
export const status = asyncHandler(async (_req, res) => send(res, await svc.branchStatus()));
