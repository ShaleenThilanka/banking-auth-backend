// AuthService: Handles authentication business logic
// Follows Single Responsibility Principle (SOLID)

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const qrcode = require('qrcode');
const pool = require('../config/database');
const { auditLog } = require('../utils/auditLogger');
const Logger = require('../utils/logger');

class AuthService {

  async register(email, password, phoneNumber, ipAddress, userAgent) {
    try {

      const userExists = await pool.query(
        'SELECT id FROM users WHERE email = ?',
        [email]
      );

      if (userExists.rows.length > 0) {
        await auditLog(null, 'REGISTER_ATTEMPT', 'user', null, ipAddress, userAgent, 
          { email, reason: 'User already exists' }, 400);
        throw new Error('User already exists');
      }

      // Hash password with appropriate salt rounds
      const saltRounds = 12; // Increased for better security
      const passwordHash = await bcrypt.hash(password, saltRounds);

      // Generate MFA secret
      const mfaSecret = speakeasy.generateSecret({
        name: `BankingApp (${email})`,
        issuer: 'Secure Banking System'
      });

      const result = await pool.query(
        `INSERT INTO users (email, password_hash, mfa_secret, phone_number) 
         VALUES (?, ?, ?, ?)`,
        [email, passwordHash, mfaSecret.base32, phoneNumber]
      );
      
      // Get the inserted user (MySQL doesn't support RETURNING)
      const insertedUser = await pool.query(
        'SELECT id, email, created_at FROM users WHERE email = ?',
        [email]
      );
      
      const user = insertedUser.rows[0];

      // Generate QR code
      const qrCodeUrl = await qrcode.toDataURL(mfaSecret.otpauth_url);

      // Audit log
      await auditLog(user.id, 'USER_REGISTERED', 'user', user.id, ipAddress, userAgent);

      return {
        user: { id: user.id, email: user.email },
        mfaSetup: {
          secret: mfaSecret.base32,
          qrCode: qrCodeUrl
        }
      };
    } catch (error) {
      Logger.error('AuthService.register failed', error, { email });
      throw error;
    }
  }

  /**
   * Authenticate user login
   */
  async login(email, password, ipAddress, userAgent) {
    try {
      // Find user
      const userResult = await pool.query(
        'SELECT * FROM users WHERE email = ?',
        [email]
      );

      if (userResult.rows.length === 0) {
        await pool.query(
          'INSERT INTO login_attempts (user_id, ip_address, user_agent, success) VALUES (?, ?, ?, ?)',
          [null, ipAddress, userAgent, false]
        );
        await auditLog(null, 'LOGIN_ATTEMPT', 'auth', null, ipAddress, userAgent, 
          { email, reason: 'User not found' }, 401);
        throw new Error('Invalid credentials');
      }

      const user = userResult.rows[0];

      // Check if account is locked
      if (user.account_locked_until && new Date(user.account_locked_until) > new Date()) {
        await auditLog(user.id, 'LOGIN_ATTEMPT_LOCKED', 'auth', user.id, ipAddress, userAgent, 
          { reason: 'Account locked' }, 403);
        throw new Error('Account is temporarily locked due to multiple failed attempts');
      }

      // Verify password
      const validPassword = await bcrypt.compare(password, user.password_hash);
      
      if (!validPassword) {
        // Increment failed attempts
        const newFailedAttempts = (user.failed_login_attempts || 0) + 1;
        let lockUntil = null;

        // Lock account after 5 failed attempts for 30 minutes
        if (newFailedAttempts >= 5) {
          lockUntil = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
        }

        await pool.query(
          `UPDATE users SET failed_login_attempts = ?, account_locked_until = ? WHERE id = ?`,
          [newFailedAttempts, lockUntil, user.id]
        );

        await pool.query(
          'INSERT INTO login_attempts (user_id, ip_address, user_agent, success) VALUES (?, ?, ?, ?)',
          [user.id, ipAddress, userAgent, false]
        );

        await auditLog(user.id, 'LOGIN_FAILED', 'auth', user.id, ipAddress, userAgent, 
          { reason: 'Invalid password', failedAttempts: newFailedAttempts }, 401);
        
        throw new Error('Invalid credentials');
      }

      // Reset failed attempts on successful login
      await pool.query(
        'UPDATE users SET failed_login_attempts = 0, account_locked_until = NULL, last_login_at = CURRENT_TIMESTAMP WHERE id = ?',
        [user.id]
      );

      // Record successful login attempt
      await pool.query(
        'INSERT INTO login_attempts (user_id, ip_address, user_agent, success) VALUES (?, ?, ?, ?)',
        [user.id, ipAddress, userAgent, true]
      );

      await auditLog(user.id, 'LOGIN_SUCCESS', 'auth', user.id, ipAddress, userAgent);

      // Check if MFA is required
      if (user.mfa_secret) {
        const tempToken = jwt.sign(
          { userId: user.id, step: 'mfa', ipAddress },
          process.env.JWT_SECRET,
          { expiresIn: '5m' }
        );

        return {
          mfaRequired: true,
          tempToken
        };
      }

      // Generate final token
      const token = this.generateToken(user);

      return {
        token,
        user: { id: user.id, email: user.email }
      };
    } catch (error) {
      Logger.error('AuthService.login failed', error, { email });
      throw error;
    }
  }

  /**
   * Verify MFA code (with OTP lockout: 10 min first time, then until admin)
   */
  async verifyMFA(tempToken, mfaCode, ipAddress, userAgent) {
    const MAX_MFA_ATTEMPTS = 5;
    const FIRST_LOCK_MINUTES = 10;

    try {
      // Verify temp token
      const decoded = jwt.verify(tempToken, process.env.JWT_SECRET);

      // Verify IP address matches
      if (decoded.ipAddress !== ipAddress) {
        await auditLog(decoded.userId, 'MFA_VERIFICATION_FAILED', 'auth', decoded.userId,
          ipAddress, userAgent, { reason: 'IP address mismatch' }, 403);
        throw new Error('Security verification failed');
      }

      // Get user (include MFA lock fields)
      const userResult = await pool.query(
        'SELECT * FROM users WHERE id = ?',
        [decoded.userId]
      );

      if (userResult.rows.length === 0) {
        throw new Error('User not found');
      }

      const user = userResult.rows[0];

      // ---- MFA lockout check: require admin unlock if previously locked ----
      if (user.mfa_requires_admin_unlock) {
        await auditLog(user.id, 'MFA_VERIFICATION_FAILED', 'auth', user.id,
          ipAddress, userAgent, { reason: 'Account locked by admin policy' }, 403);
        throw new Error('Account locked due to multiple wrong OTP attempts. Please contact administrator to unlock.');
      }

      // ---- MFA lockout check: first-time lock (10 minutes) ----
      const now = new Date();
      const mfaLockedUntil = user.mfa_locked_until ? new Date(user.mfa_locked_until) : null;
      if (mfaLockedUntil && mfaLockedUntil > now) {
        await auditLog(user.id, 'MFA_VERIFICATION_FAILED', 'auth', user.id,
          ipAddress, userAgent, { reason: 'MFA temporarily locked' }, 403);
        throw new Error('Too many wrong OTP attempts. Try again after 10 minutes.');
      }

      // If lock expired (first time), clear lock fields so they can try again
      if (mfaLockedUntil && mfaLockedUntil <= now && (user.mfa_lock_count || 0) === 1) {
        await pool.query(
          'UPDATE users SET mfa_locked_until = NULL, mfa_failed_attempts = 0 WHERE id = ?',
          [user.id]
        );
      }

      // Verify MFA code (TOTP)
      const verified = speakeasy.totp.verify({
        secret: user.mfa_secret,
        encoding: 'base32',
        token: mfaCode,
        window: 1
      });

      if (!verified) {
        const newMfaAttempts = (user.mfa_failed_attempts || 0) + 1;
        const mfaLockCount = user.mfa_lock_count || 0;

        if (newMfaAttempts >= MAX_MFA_ATTEMPTS) {
          // First time: lock for 10 minutes
          if (mfaLockCount === 0) {
            const lockUntil = new Date(Date.now() + FIRST_LOCK_MINUTES * 60 * 1000);
            await pool.query(
              'UPDATE users SET mfa_failed_attempts = ?, mfa_locked_until = ?, mfa_lock_count = 1 WHERE id = ?',
              [newMfaAttempts, lockUntil, user.id]
            );
            await auditLog(user.id, 'MFA_LOCKED_10MIN', 'auth', user.id, ipAddress, userAgent,
              { reason: 'Too many wrong OTP', lockMinutes: FIRST_LOCK_MINUTES }, 403);
            throw new Error('Too many wrong OTP attempts. Account locked for 10 minutes.');
          } else {
            // Next time: lock until admin unlocks
            await pool.query(
              'UPDATE users SET mfa_failed_attempts = ?, mfa_requires_admin_unlock = TRUE, mfa_locked_until = NULL WHERE id = ?',
              [newMfaAttempts, user.id]
            );
            await auditLog(user.id, 'MFA_LOCKED_UNTIL_ADMIN', 'auth', user.id, ipAddress, userAgent,
              { reason: 'Repeated wrong OTP after first lock' }, 403);
            throw new Error('Account locked due to repeated wrong OTP. Contact administrator to unlock.');
          }
        }

        await pool.query(
          'UPDATE users SET mfa_failed_attempts = ? WHERE id = ?',
          [newMfaAttempts, user.id]
        );
        await auditLog(user.id, 'MFA_VERIFICATION_FAILED', 'auth', user.id,
          ipAddress, userAgent, { reason: 'Invalid MFA code', attempts: newMfaAttempts }, 401);
        throw new Error('Invalid MFA code');
      }

      // Success: reset MFA failed attempts
      await pool.query(
        'UPDATE users SET mfa_failed_attempts = 0, mfa_locked_until = NULL WHERE id = ?',
        [user.id]
      );

      const token = this.generateToken(user);
      await auditLog(user.id, 'MFA_VERIFICATION_SUCCESS', 'auth', user.id, ipAddress, userAgent);

      return {
        token,
        user: { id: user.id, email: user.email }
      };
    } catch (error) {
      Logger.error('AuthService.verifyMFA failed', error);
      throw error;
    }
  }

  /**
   * Generate JWT token
   */
  generateToken(user) {
    return jwt.sign(
      { 
        userId: user.id, 
        email: user.email,
        iat: Math.floor(Date.now() / 1000)
      },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '24h' }
    );
  }

  /**
   * Get user profile
   */
  async getProfile(userId) {
    try {
      const userResult = await pool.query(
        'SELECT id, email, phone_number, created_at, last_login_at FROM users WHERE id = ?',
        [userId]
      );

      if (userResult.rows.length === 0) {
        throw new Error('User not found');
      }

      return userResult.rows[0];
    } catch (error) {
      Logger.error('AuthService.getProfile failed', error, { userId });
      throw error;
    }
  }
}

module.exports = new AuthService();

