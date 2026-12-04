import { supabaseAdmin, supabaseAnon } from '../config/supabase.js';
import { getPatientByUserId, getUserById } from '../repositories/authRepository.js';

// Validates the bearer token, loads the user, and attaches auth context to req.user.
export async function authenticate(req, res, next) {
  try {
    // 1. Require a Bearer token in the Authorization header.
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Authentication is required.' });
    }

    // 2. Extract the raw token from the header.
    const token = authHeader.split(' ')[1];

    // 3. Verify the token with Supabase's anon client (validates the session).
    const { data: { user: authUser }, error } = await supabaseAnon.auth.getUser(token);

    if (error || !authUser) {
      return res.status(401).json({ message: 'Session is invalid or expired.' });
    }

    // 4. Load the local user record and reject deactivated accounts.
    const user = await getUserById(authUser.id);
    if (!user || !user.is_active) {
      return res.status(401).json({ message: 'Session is invalid or expired.' });
    }

    // 5. Attach linked patient profile, if one exists.
    const patient = await getPatientByUserId(user.id);

    // 6. Build the auth context attached to the request.
    req.user = {
      ...user,
      email_verified_at: authUser.email_confirmed_at || user.email_verified_at,
      must_change_password: user.must_change_password,
      patient_id: patient?.id || null,
      access_token: token,
    };

    // 7. Endpoints a user may still call while forced to change their password.
    const allowedDuringPasswordChange = [
      '/api/auth/me',
      '/api/auth/logout',
      '/api/auth/change-password',
      '/api/auth/complete-first-login',
    ].includes(req.originalUrl.split('?')[0]);

    // 8. Block all other routes until the temporary password is changed.
    if (req.user.must_change_password && !allowedDuringPasswordChange) {
      return res.status(403).json({
        message: 'Change your temporary password before continuing.',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }

    // 9. All checks passed — continue to the route handler.
    return next();
  } catch (error) {
    console.error('AUTH MIDDLEWARE CRASH:', error);
    return res.status(500).json({ message: 'Internal server error during authentication.' });
  }
}

// Blocks access until the user's email address has been verified.
export function requireVerifiedEmail(req, res, next) {
  // 1. Reject if no verified email timestamp is present.
  if (!req.user?.email_verified_at) {
    return res.status(403).json({ message: 'Verify your email address before continuing.' });
  }
  // 2. Email is verified — continue.
  return next();
}

// Restricts access to users whose role is in the provided list.
export function requireRole(...roles) {
  return (req, res, next) => {
    // 1. Reject if unauthenticated or role not in the allowed list.
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    // 2. Role allowed — continue.
    return next();
  };
}

// Restricts access to admins flagged as super admins.
export function requireSuperAdmin(req, res, next) {
  // 1. Reject unless the user is an admin with the super-admin flag set.
  if (!req.user || req.user.role !== 'admin' || req.user.is_super_admin !== true) {
    return res.status(403).json({ message: 'Super Admin privileges are required for this action.' });
  }
  // 2. Super admin confirmed — continue.
  return next();
}