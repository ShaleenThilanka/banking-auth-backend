const express = require('express');
const router = express.Router();
const { unlockUserMFA } = require('../controllers/AdminController');

// Unlock user after MFA lockout (until admin). For production, add admin authentication.
// POST /api/admin/users/:userId/unlock
router.post('/users/:userId/unlock', unlockUserMFA);

module.exports = router;
