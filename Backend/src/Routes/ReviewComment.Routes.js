import { Router } from 'express';
import {
  submitCommentPublic,
  getCommentsPublic,
  getCommentsAdmin,
  updateCommentStatusAdmin,
  deleteCommentAdmin,
  bulkModerateCommentsAdmin,
} from '../Controllers/ReviewComment.Controller.js';
import checkAuth, { adminChecker } from '../Middleware/authentication.Mw.js';
import { commentLimiter } from '../Validators/RateLimiting.js';

const router = Router();

// =============================================================================
// ADMIN MODERATION ROUTES (must be registered BEFORE public /:slug routes)
// Requires authenticated session with Admin or SuperAdmin role.
// =============================================================================
router.get('/admin/comments', checkAuth, adminChecker, getCommentsAdmin);
router.post('/admin/comments/bulk', checkAuth, adminChecker, bulkModerateCommentsAdmin);
router.patch('/admin/comments/:id/status', checkAuth, adminChecker, updateCommentStatusAdmin);
router.delete('/admin/comments/:id', checkAuth, adminChecker, deleteCommentAdmin);

// =============================================================================
// PUBLIC COMMENT ROUTES
// =============================================================================
router.post('/:slug/comments', commentLimiter, submitCommentPublic);
router.get('/:slug/comments', getCommentsPublic);

export default router;
