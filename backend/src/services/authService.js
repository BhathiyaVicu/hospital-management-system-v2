import { randomUUID } from 'node:crypto';
import { getEnv } from '../config/env.js';
import { supabaseAdmin, supabaseAnon } from '../config/supabase.js';
import * as authRepository from '../repositories/authRepository.js';
import { run } from '../repositories/supabaseHelpers.js';
import { recordActivity } from './auditService.js';
import { randomBytes } from 'node:crypto';

// Same message for every reset request, so attackers can't tell if an email exists.
const GENERIC_RESET_MESSAGE = 'If an account exists for this email, password reset instructions will be sent.';
// Same idea for verification resends.
const GENERIC_VERIFICATION_MESSAGE = 'If the account can be verified, a verification link will be sent.';

// Builds an Error carrying an HTTP status code.
function authError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Public sign-up: creates the patient account and sends a verification email.
export async function register({ name, email, password, phone }) {
  await authRepository.registerPatient({ name, email, password, phone });
  return { message: 'Registration created. Check your email to verify your account.' };
}

// Receptionist registers a patient at their clinic.
export async function registerPatientAtClinic({ name, email, phone, clinicId, actor, request }) {
  // 1. Generate a random temporary password (patient resets it later).
  const password = randomBytes(16).toString('hex');   
  const user = await authRepository.registerPatient({ name, email, password, phone });

  // 2. Link the new patient to the clinic.
  await run(supabaseAdmin.from('patient_clinics').insert({
    patient_id: user.patient_id, clinic_id: clinicId, created_by_user_id: actor.id,
  }));
  
  // 3. Write an audit entry for the registration.
  await recordActivity({
    actor, targetUserId: user.id, eventType: 'patient.registered_by_receptionist', request, details: { clinicId },
  });
  
  return {
    patientId: user.patient_id, name: user.name, email: user.email,
    message: 'Patient registered. They must verify their email, then use Forgot password to set their sign-in password.',
  };
}

// Signs a user in and returns tokens plus a user summary.
export async function login({ email, password }, request) {
  // 1. Authenticate against Supabase.
  const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password });
  const authUser = data?.user;
  const user = authUser ? await authRepository.getUserById(authUser.id) : null;

  // 2. Reject bad credentials or deactivated accounts (audited as failure).
  if (error || !authUser || !user || !user.is_active) {
    await recordActivity({
      actor: user ? { id: user.id, role: user.role } : null,
      targetUserId: user?.id || null, attemptedEmail: email, eventType: 'login.failed', success: false, request,
    });
    throw authError('Invalid email or password.', 401);
  }

  // 3. Require a verified email before allowing entry.
  if (!authUser.email_confirmed_at || !user.email_verified_at) {
    await recordActivity({
      actor: { id: user.id, role: user.role }, targetUserId: user.id, attemptedEmail: email,
      eventType: 'login.failed', success: false, request, details: { reason: 'email_not_verified' },
    });
    throw authError('Verify your email address before signing in.', 403);
  }

  // 4. Audit the successful login and return the session.
  const patient = await authRepository.getPatientByUserId(user.id);
  await recordActivity({
    actor: { id: user.id, role: user.role }, targetUserId: user.id, attemptedEmail: email,
    eventType: 'login.succeeded', request,
  });
  return {
    token: data.session.access_token,
    refreshToken: data.session.refresh_token,
    expiresAt: new Date(data.session.expires_at * 1000),
    user: {
      id: user.id, name: user.name, email: user.email, role: user.role,
      isSuperAdmin: user.is_super_admin === true,
      mustChangePassword: user.must_change_password, patient_id: patient?.id || null,
    },
  };
}

// Exchanges a refresh token for a new session.
export async function refreshSession(refreshToken) {
  // 1. Refresh with Supabase.
  const { data, error } = await supabaseAnon.auth.refreshSession({ refresh_token: refreshToken });
  const authUser = data?.user;
  const user = authUser ? await authRepository.getUserById(authUser.id) : null;

  // 2. Reject if refresh failed or the local account is inactive.
  if (error || !data?.session || !authUser || !user || !user.is_active) {
    throw authError('Session refresh failed. Please sign in again.', 401);
  }

  // 3. Return the new tokens and user summary.
  const patient = await authRepository.getPatientByUserId(user.id);
  return {
    token: data.session.access_token,
    refreshToken: data.session.refresh_token,
    expiresAt: new Date(data.session.expires_at * 1000),
    user: {
      id: user.id, name: user.name, email: user.email, role: user.role,
      isSuperAdmin: user.is_super_admin === true,
      mustChangePassword: user.must_change_password, patient_id: patient?.id || null,
    },
  };
}

// Confirms an email using either an OTP, a token hash, or a live access token.
export async function verifyEmail(email, token, accessToken = null) {
  // 1. Decide which Supabase flow to use based on the inputs.
  const isEmailOtp = Boolean(email && /^\d{6,8}$/.test(token));
  const { data, error } = accessToken
    ? await supabaseAdmin.auth.getUser(accessToken)
    : isEmailOtp
      ? await supabaseAnon.auth.verifyOtp({ email, token, type: 'signup' })
      : await supabaseAnon.auth.verifyOtp({ token_hash: token, type: 'signup' });

  // 2. Reject invalid, expired, or mismatched verifications.
  if (error || !data.user || (email && data.user.email?.toLowerCase() !== email.toLowerCase())) {
    throw authError('This verification link is invalid, expired, or already used.', 400);
  }

  // 3. Return the local user record.
  return authRepository.getUserById(data.user.id);
}

// Sends a fresh verification email (always returns the same generic message).
export async function resendVerification(email) {
  // 1. Ask Supabase to resend; log but never reveal failures.
  const { error } = await supabaseAnon.auth.resend({
    type: 'signup', email,
    options: { emailRedirectTo: `${getEnv().FRONTEND_URL}/auth/callback` },
  });
  if (error) console.warn('Supabase verification email could not be resent:', error.message);

  // 2. Return the generic response.
  return { message: GENERIC_VERIFICATION_MESSAGE };
}

// Revokes the user's Supabase session globally.
export async function logout(accessToken) {
  if (!accessToken) return;
  const { error } = await supabaseAdmin.auth.admin.signOut(accessToken, 'global');
  if (error) throw new Error(error.message);
}

// Writes an audit entry for a logout.
export async function recordLogout(user, request) {
  await recordActivity({
    actor: { id: user.id, role: user.role }, targetUserId: user.id, eventType: 'logout', request,
  });
}

// Changes the user's password, requires the current one, and returns a fresh session.
export async function changePassword(user, { currentPassword, newPassword }, request) {
  // 1. Confirm the current password by attempting a sign-in.
  const { error: signInError } = await supabaseAnon.auth.signInWithPassword({ email: user.email, password: currentPassword });
  if (signInError) {
    await recordActivity({
      actor: { id: user.id, role: user.role }, targetUserId: user.id,
      eventType: 'password.change.failed', success: false, request,
    });
    throw authError('Current password is incorrect.', 400);
  }

  // 2. Update the password via admin API and clear the "must change" flag.
  const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, { password: newPassword });
  if (error) throw authError(error.message, 400);
  await run(supabaseAdmin.from('users').update({ must_change_password: false }).eq('id', user.id));

  // 3. Sign in with the new password to issue a fresh session.
  const { data: sessionData, error: sessionError } = await supabaseAnon.auth.signInWithPassword({
    email: user.email,
    password: newPassword,
  });
  if (sessionError || !sessionData.session) {
    throw authError('Password changed, but a new session could not be established. Please sign in with your new password.', 500);
  }

  // 4. Audit and return the new tokens.
  await recordActivity({
    actor: { id: user.id, role: user.role }, targetUserId: user.id,
    eventType: 'password.changed', request,
  });
  return {
    token: sessionData.session.access_token,
    refreshToken: sessionData.session.refresh_token,
    user: { id: user.id, role: user.role },
  };
}

// Marks the first-login step as complete (no password change required).
export async function completeFirstLogin(user, request) {
  // 1. Nothing to do if the flag is already cleared.
  if (!user.must_change_password) return { id: user.id, role: user.role };

  // 2. Clear the flag and audit the action.
  await run(supabaseAdmin.from('users').update({ must_change_password: false }).eq('id', user.id));
  await recordActivity({
    actor: { id: user.id, role: user.role },
    targetUserId: user.id,
    eventType: 'password.first_login.continued',
    request,
  });
  return { id: user.id, role: user.role };
}

// Sends a password-reset email (always returns the same generic message).
export async function requestPasswordReset(email) {
  // 1. Ask Supabase to send the reset link.
  const { error } = await supabaseAnon.auth.resetPasswordForEmail(email, {
    redirectTo: `${getEnv().FRONTEND_URL}/reset-password`,
  });
  if (error) console.warn('Supabase password reset email could not be sent:', error.message);

  // 2. Return the generic response.
  return { message: GENERIC_RESET_MESSAGE };
}

// Completes a password reset given a valid access token from the reset link.
export async function resetPassword(accessToken, newPassword) {
  // 1. Require a token.
  if (!accessToken) throw authError('The password reset link is invalid or expired.', 400);

  // 2. Confirm the token belongs to a real user.
  const { data, error: verifyError } = await supabaseAdmin.auth.getUser(accessToken);
  if (verifyError || !data.user) throw authError('The password reset link is invalid or expired.', 400);

  // 3. Set the new password via the admin API.
  const { error } = await supabaseAdmin.auth.admin.updateUserById(data.user.id, { password: newPassword });
  if (error) throw authError(error.message, 400);
}