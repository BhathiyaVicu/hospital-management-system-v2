import { supabaseAdmin } from '../config/supabase.js';
import { run, rows, pagedRows, paginate, byId, matches } from './supabaseHelpers.js';
import { getAvailabilitySlots, zonedDateTime } from './doctorsRepository.js';

// Current time as an ISO string.
const now = () => new Date().toISOString();

// Returns the calendar date (YYYY-MM-DD) for a moment in a given time zone.
function localDate(instant, timeZone = 'UTC') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(instant));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

// Returns the day after a YYYY-MM-DD string.
function followingDate(date) {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

// Fetches a doctor's appointments that fall on one local calendar day.
async function appointmentsOnLocalDay(doctorId, date, timeZone) {
  // 1. Convert the local day into its UTC start/end bounds.
  const start = zonedDateTime(date, '00:00', timeZone || 'UTC');
  const end = zonedDateTime(followingDate(date), '00:00', timeZone || 'UTC');

  // 2. Query appointments that begin inside those bounds.
  return pagedRows(() => supabaseAdmin.from('appointments')
    .select('id,doctor_id,scheduled_start,scheduled_end,status')
    .eq('doctor_id', doctorId)
    .gte('scheduled_start', start.toISOString())
    .lt('scheduled_start', end.toISOString()));
}

// Loads appointments plus the related lookup tables, all indexed by id.
async function appointmentContext() {
  const [appointments, doctors, users, clinics, patients] = await Promise.all([
    rows('appointments'), rows('doctors'), rows('users'), rows('clinics'), rows('patients'),
  ]);
  return { appointments, doctors: byId(doctors), users: byId(users), clinics: byId(clinics), patients: byId(patients) };
}

// Joins one appointment with its doctor, clinic, and patient records.
function appointmentView(appointment, context) {
  const doctor = context.doctors.get(appointment.doctor_id);
  const doctorUser = context.users.get(doctor?.user_id);
  const clinic = context.clinics.get(doctor?.clinic_id);
  const patient = context.patients.get(appointment.patient_id);
  const patientUser = context.users.get(patient?.user_id);
  return { appointment, doctor, doctorUser, clinic, patient, patientUser };
}

// True if any non-cancelled appointment overlaps the given time range.
export function hasAppointmentOverlap(appointments, start, end, excludeId = null) {
  const startTime = new Date(start).getTime();
  const endTime = new Date(end).getTime();
  return appointments.some((appointment) => appointment.id !== excludeId
    && appointment.status !== 'cancelled'
    && new Date(appointment.scheduled_start).getTime() < endTime
    && new Date(appointment.scheduled_end).getTime() > startTime);
}

// Books an appointment after verifying the doctor, patient, and slot are all valid.
export async function createAppointment({
  patientId, doctorId, scheduledStart, reason, createdByUserId = null,
  isWalkIn = false, walkInReason = null, clinicId = null, allowedClinicIds = null,
}) {
  // 1. Fetch the doctor and patient records.
  const doctorResult = await supabaseAdmin.from('doctors').select('*').eq('id', doctorId).maybeSingle();
  const doctor = doctorResult.data;

  const patientResult = await supabaseAdmin.from('patients').select('id, user_id').eq('id', patientId).maybeSingle();
  const patient = patientResult.data;

  if (!doctor || !patient) return { unavailable: true, reason: 'doctor_or_patient_not_found' };

  // 2. Ensure the doctor's account and clinic are active and the doctor accepts bookings.
  const accountResult = await supabaseAdmin.from('users').select('is_active').eq('id', doctor.user_id).maybeSingle();
  const clinicResult = doctor.clinic_id
    ? await supabaseAdmin.from('clinics').select('is_active').eq('id', doctor.clinic_id).maybeSingle()
    : { data: { is_active: true } };

  if (!accountResult.data?.is_active || !clinicResult.data?.is_active) {
    return { unavailable: true, reason: 'doctor_or_clinic_inactive' };
  }
  if (doctor.approval_status !== 'approved' || !doctor.is_accepting_appointments) {
    return { unavailable: true, reason: 'doctor_not_accepting_appointments' };
  }

  // 3. Ensure the patient's account is active.
  const patientUser = await supabaseAdmin.from('users').select('is_active').eq('id', patient.user_id).maybeSingle();
  if (!patientUser.data?.is_active) return { unavailable: true, reason: 'patient_inactive' };

  // 4. Confirm the requested start time is a real available slot.
  const slots = await getAvailabilitySlots(doctorId);
  const selectedSlot = slots.find((slot) => new Date(slot.startAt).getTime() === new Date(scheduledStart).getTime());
  if (!selectedSlot) return { unavailable: true, reason: 'slot_not_available' };

  // 5. Reject if another appointment already overlaps the slot.
  const appointments = await appointmentsOnLocalDay(doctorId, selectedSlot.date, doctor.time_zone);
  if (hasAppointmentOverlap(appointments, selectedSlot.startAt, selectedSlot.endAt)) {
    return { unavailable: true, reason: 'slot_already_booked' };
  }

  // 6. Insert the appointment and return it with both user ids attached.
  const { data: appointment, error } = await supabaseAdmin.from('appointments').insert({
    patient_id: patientId,
    doctor_id: doctorId,
    scheduled_start: selectedSlot.startAt,
    scheduled_end: selectedSlot.endAt,
    status: 'confirmed',
    reason: reason || null,
    consultation_fee_snapshot: doctor.consultation_fee,
    created_by_user_id: createdByUserId,
    is_walk_in: isWalkIn,
    walk_in_reason: walkInReason,
  }).select('*').single();

  if (error) return { unavailable: true, reason: error.message };

  return {
    appointment: {
      ...appointment,
      doctor_user_id: doctor.user_id,
      patient_user_id: patient.user_id,
    },
  };
}

// Lists a patient's appointments with view, search, clinic, date, and sort filters.
export async function listPatientAppointments(patientId, {
  limit, offset, view = 'all', search = '', clinic = '', date = '', sort = 'newest',
}) {
  // 1. Load the shared lookup context once.
  const context = await appointmentContext();

  // 2. Keep only this patient's appointments that match the active filters.
  const items = context.appointments.flatMap((appointment) => {
    if (appointment.patient_id !== patientId) return [];
    const joined = appointmentView(appointment, context);

    // 2a. Apply the view filter (upcoming / past / cancelled).
    if (view === 'upcoming' && !(appointment.status === 'confirmed' && new Date(appointment.scheduled_start) >= new Date())) return [];
    if (view === 'past' && !(appointment.status !== 'cancelled'
      && (appointment.status === 'completed' || new Date(appointment.scheduled_start) < new Date()))) return [];
    if (view === 'cancelled' && appointment.status !== 'cancelled') return [];

    // 2b. Apply search, clinic, and date filters.
    if (search && !matches(joined.doctorUser?.name, search) && !matches(joined.clinic?.name, search)) return [];
    if (clinic && !matches(joined.clinic?.name, clinic) && !matches(joined.clinic?.city, clinic)) return [];
    if (date && localDate(appointment.scheduled_start, joined.doctor?.time_zone) !== date) return [];

    // 2c. Shape the row for the client.
    return [{
      id: appointment.id, scheduled_start: appointment.scheduled_start, scheduled_end: appointment.scheduled_end,
      status: appointment.status, reason: appointment.reason,
      consultation_fee_snapshot: appointment.consultation_fee_snapshot, cancelled_at: appointment.cancelled_at,
      can_cancel: appointment.status === 'confirmed' && new Date(appointment.scheduled_start) > new Date(),
      doctor_name: joined.doctorUser?.name, doctor_title: joined.doctor?.professional_title,
      doctor_image: joined.doctor?.profile_image_url, time_zone: joined.doctor?.time_zone,
      clinic_name: joined.clinic?.name, clinic_city: joined.clinic?.city, clinic_address: joined.clinic?.address,
      doctor_id: joined.doctor?.id,
    }];
  }).sort((a, b) => sort === 'oldest'
    ? new Date(a.scheduled_start) - new Date(b.scheduled_start)
    : new Date(b.scheduled_start) - new Date(a.scheduled_start));

  // 3. Return the current page plus total count.
  return { appointments: paginate(items, limit, offset), total: items.length };
}

// Returns one of the patient's appointments with full detail.
export async function getPatientAppointment(patientId, appointmentId) {
  // 1. Load the appointment for this patient only.
  const { data: appointment } = await run(supabaseAdmin.from('appointments').select('*')
    .eq('patient_id', patientId).eq('id', appointmentId).maybeSingle());
  if (!appointment) return null;

  // 2. Join with doctor, clinic, and patient info.
  const context = await appointmentContext();
  const joined = appointmentView(appointment, context);

  // 3. Return the detailed view.
  return {
    id: appointment.id, scheduled_start: appointment.scheduled_start, scheduled_end: appointment.scheduled_end,
    status: appointment.status, reason: appointment.reason,
    consultation_fee_snapshot: appointment.consultation_fee_snapshot, created_at: appointment.created_at,
    cancelled_at: appointment.cancelled_at,
    can_cancel: appointment.status === 'confirmed' && new Date(appointment.scheduled_start) > new Date(),
    doctor_name: joined.doctorUser?.name, doctor_title: joined.doctor?.professional_title,
    doctor_image: joined.doctor?.profile_image_url, time_zone: joined.doctor?.time_zone,
    clinic_name: joined.clinic?.name, clinic_city: joined.clinic?.city, clinic_address: joined.clinic?.address,
    clinic_phone: joined.clinic?.phone, doctor_id: joined.doctor?.id,
  };
}

// Cancels a patient's own appointment if it's still cancellable.
export async function cancelPatientAppointment(patientId, appointmentId, userId) {
  // 1. Load the appointment and verify it can be cancelled.
  const { data: current } = await run(supabaseAdmin.from('appointments').select('*')
    .eq('patient_id', patientId).eq('id', appointmentId).maybeSingle());
  if (!current || current.status !== 'confirmed' || ['completed', 'no_show'].includes(current.workflow_status)
    || new Date(current.scheduled_start) <= new Date()) return null;

  // 2. Update the status; guard with status='confirmed' to avoid double-cancel races.
  const updated = await run(supabaseAdmin.from('appointments').update({
    status: 'cancelled', cancelled_at: now(), cancellation_actor_user_id: userId, updated_by_user_id: userId,
  }).eq('id', appointmentId).eq('status', 'confirmed').select('id,status,doctor_id').maybeSingle());
  if (!updated.data) return null;

  // 3. Attach the doctor's and patient's user ids for callers that notify.
  const [doctor, patient] = await Promise.all([
    run(supabaseAdmin.from('doctors').select('user_id').eq('id', updated.data.doctor_id).maybeSingle()),
    run(supabaseAdmin.from('patients').select('user_id').eq('id', patientId).maybeSingle()),
  ]);
  return {
    ...current, ...updated.data,
    doctor_user_id: doctor.data?.user_id, patient_user_id: patient.data?.user_id,
  };
}

// Patient-facing reschedule: restricts by patient ownership.
export async function reschedulePatientAppointment(patientId, appointmentId, scheduledStart, userId = null) {
  return reschedule(appointmentId, scheduledStart, userId, { patientId });
}

// Clinic-facing reschedule: restricts by clinic access.
export async function rescheduleClinicAppointment({ appointmentId, scheduledStart, userId, allowedClinicIds }) {
  return reschedule(appointmentId, scheduledStart, userId, { allowedClinicIds });
}

// Shared reschedule logic for both patient and clinic callers.
async function reschedule(appointmentId, scheduledStart, userId, { patientId, allowedClinicIds }) {
  // 1. Load and validate the appointment for the caller's access scope.
  const { data: appointment } = await run(supabaseAdmin.from('appointments').select('*').eq('id', appointmentId).maybeSingle());
  if (!appointment || (patientId && appointment.patient_id !== patientId)
    || appointment.status !== 'confirmed' || ['completed', 'no_show'].includes(appointment.workflow_status)
    || new Date(appointment.scheduled_start) <= new Date()) return { unavailable: true };

  // 2. Enforce clinic scoping when the caller is clinic staff.
  const { data: doctor } = await run(supabaseAdmin.from('doctors').select('clinic_id,user_id').eq('id', appointment.doctor_id).maybeSingle());
  if (allowedClinicIds && !allowedClinicIds.includes(doctor?.clinic_id)) return { unavailable: true };

  // 3. Confirm the new time is a real available slot.
  const slots = await getAvailabilitySlots(appointment.doctor_id);
  const selectedSlot = slots.find((slot) => new Date(slot.startAt).getTime() === new Date(scheduledStart).getTime());
  if (!selectedSlot) return { unavailable: true };

  // 4. Reject if another appointment already overlaps the new slot.
  const { data: doctorRecord } = await run(supabaseAdmin.from('doctors').select('time_zone')
    .eq('id', appointment.doctor_id).maybeSingle());
  const selectedSlotDate = localDate(new Date(selectedSlot.startAt), doctorRecord?.time_zone || 'UTC');
  const dayAppointments = await appointmentsOnLocalDay(appointment.doctor_id, selectedSlotDate, doctorRecord?.time_zone);
  if (hasAppointmentOverlap(dayAppointments, selectedSlot.startAt, selectedSlot.endAt, appointmentId)) return { unavailable: true };

  // 5. Update the appointment and return it with user ids attached.
  const { data: updated } = await run(supabaseAdmin.from('appointments').update({
    scheduled_start: selectedSlot.startAt, scheduled_end: selectedSlot.endAt, updated_by_user_id: userId,
  }).eq('id', appointmentId).select('*').single());
  const { data: patient } = await run(supabaseAdmin.from('patients').select('user_id')
    .eq('id', appointment.patient_id).maybeSingle());
  return {
    appointment: {
      ...updated, doctor_user_id: doctor?.user_id, patient_user_id: patient?.user_id,
    },
  };
}

// Clinic-facing cancel: restricted to the caller's allowed clinics.
export async function cancelClinicAppointment(appointmentId, userId, allowedClinicIds) {
  // 1. Load the appointment and verify it can be cancelled.
  const { data: appointment } = await run(supabaseAdmin.from('appointments').select('*').eq('id', appointmentId).maybeSingle());
  if (!appointment || appointment.status !== 'confirmed' || ['completed', 'no_show'].includes(appointment.workflow_status)
    || new Date(appointment.scheduled_start) <= new Date()) return null;

  // 2. Enforce clinic scoping.
  const { data: doctor } = await run(supabaseAdmin.from('doctors').select('clinic_id,user_id').eq('id', appointment.doctor_id).maybeSingle());
  if (!allowedClinicIds.includes(doctor?.clinic_id)) return null;

  // 3. Cancel with a status='confirmed' guard to avoid double-cancel races.
  const { data: updated } = await run(supabaseAdmin.from('appointments').update({
    status: 'cancelled', cancelled_at: now(), cancellation_actor_user_id: userId, updated_by_user_id: userId,
  }).eq('id', appointmentId).eq('status', 'confirmed').select('id,status,doctor_id').maybeSingle());
  if (!updated) return null;

  // 4. Attach the patient's user id for callers that notify.
  const { data: patient } = await run(supabaseAdmin.from('patients').select('user_id')
    .eq('id', appointment.patient_id).maybeSingle());
  return {
    ...appointment, ...updated,
    doctor_user_id: doctor.user_id, patient_user_id: patient?.user_id,
  };
}