// AdminController: Unlock user after password or MFA lockout (for demo; in production protect with admin auth)

const pool = require('../config/database');
const { auditLog } = require('../utils/auditLogger');
const Logger = require('../utils/logger');

/**
 * Unlock user: clears both PASSWORD lockout and MFA lockout so they can log in again.
 * - Password lock: after 5 wrong passwords, account_locked_until blocks login for 30 min.
 * - MFA lock: after 5 wrong OTPs, first time 10 min lock, next time until admin.
 */
async function unlockUserMFA(req, res) {
  try {
    const userId = parseInt(req.params.userId, 10);
    if (!userId || isNaN(userId)) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }

    const result = await pool.query(
      'SELECT id, email FROM users WHERE id = ?',
      [userId]
    );
    const user = result.rows[0];
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Clear both password lockout and MFA lockout
    await pool.query(
      `UPDATE users SET 
        failed_login_attempts = 0, 
        account_locked_until = NULL,
        mfa_requires_admin_unlock = FALSE, 
        mfa_locked_until = NULL, 
        mfa_failed_attempts = 0, 
        mfa_lock_count = 0 
       WHERE id = ?`,
      [userId]
    );

    const ipAddress = req.ip || req.connection?.remoteAddress;
    const userAgent = req.headers['user-agent'];
    await auditLog(userId, 'ADMIN_UNLOCK', 'user', userId, ipAddress, userAgent, { unlockedBy: 'admin' }, 200);

    Logger.success('Admin unlocked user (password + MFA)', { userId, email: user.email });
    res.json({
      message: 'User lock has been cleared (password and MFA). They can try logging in again.',
      user: { id: user.id, email: user.email }
    });
  } catch (error) {
    Logger.error('Admin unlock failed', error, { userId: req.params.userId });
    res.status(500).json({ error: 'Failed to unlock user' });
  }
}

module.exports = { unlockUserMFA };
