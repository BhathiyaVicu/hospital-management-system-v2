import { supabaseAdmin, supabaseAnon } from '../config/supabase.js';
import { run } from './supabaseHelpers.js';

export async function registerPatient({ name, email, password, phone }) {
  // 1. Create the user in Supabase Auth
  const { data, error } = await supabaseAnon.auth.signUp({
    email, password,
    options: {
      data: { name, role: 'patient' },
      emailRedirectTo: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/auth/callback`,
    },
  });

  // Handle auth failure
  if (error) {
    const failure = new Error(error.message);
    failure.status = 400;
    throw failure;
  }
  if (!data.user) throw new Error('Supabase Auth did not return the registered user.');

  // 2. Fetch the mirrored profile from the public.users table
  const { data: profile } = await run(supabaseAdmin.from('users').select('id,name,email,role,email_verified_at')
    .eq('id', data.user.id).maybeSingle());
  if (!profile) throw new Error('Supabase Auth user profile trigger did not create public.users.');

  // 3. Create the patient-specific record and link it to the user
  const { data: patient } = await run(supabaseAdmin.from('patients').insert({
    user_id: data.user.id, phone: phone || null,
  }).select('id').single());

  return { ...profile, patient_id: patient.id };
}

export async function getUserById(userId) {
  // Retrieve user profile from the database by user ID
  const { data } = await run(supabaseAdmin.from('users').select('*').eq('id', userId).maybeSingle());
  return data || null;
}

export async function getPatientByUserId(userId) {
  // Retrieve patient ID linked to this user ID (needed for booking appointments)
  const { data } = await run(supabaseAdmin.from('patients').select('id').eq('user_id', userId).maybeSingle());
  return data || null;
}