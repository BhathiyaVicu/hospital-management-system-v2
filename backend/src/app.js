import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { supabaseAdmin } from './config/supabase.js';
import { corsOptions } from './config/cors.js';
import { getEnv } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import appointmentRoutes from './routes/appointmentRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import authRoutes from './routes/authRoutes.js';
import clinicRoutes from './routes/clinicRoutes.js';
import doctorRoutes from './routes/doctorRoutes.js';
import doctorWorkspaceRoutes from './routes/doctorWorkspaceRoutes.js';
import patientRoutes from './routes/patientRoutes.js';
import receptionistRoutes from './routes/receptionistRoutes.js';
import specialtyRoutes from './routes/specialtyRoutes.js';
import staffSupportRoutes from './routes/staffSupportRoutes.js';
import supportRoutes from './routes/supportRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';

// Builds and configures the Express app. Env and healthCheck are injectable for tests.
export function createApp({ env = getEnv(), healthCheck = () => supabaseAdmin.from('users').select('id').limit(1) } = {}) {
  const app = express();

  // 1. Base security and parsing middleware.
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors(corsOptions(env)));
  app.use(express.json({ limit: '32kb' }));

  // 2. Make the resolved env available to every request.
  app.use((req, res, next) => {
    req.env = env;
    next();
  });

  // 3. Health check — pings the database to confirm connectivity.
  app.get('/api/health', async (req, res) => {
    try {
      const result = await healthCheck();
      if (result?.error) throw result.error;
      return res.json({ status: 'ok', database: 'connected' });
    } catch {
      return res.status(503).json({ status: 'error', database: 'unavailable' });
    }
  });

  // 4. Mount feature route groups.
  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/patients', patientRoutes);
  app.use('/api/doctors', doctorRoutes);
  app.use('/api/doctor', doctorWorkspaceRoutes);
  app.use('/api/receptionist', receptionistRoutes);
  app.use('/api/specialties', specialtyRoutes);
  app.use('/api/clinics', clinicRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/staff/support', staffSupportRoutes);
  app.use('/api/notifications', notificationRoutes);

  // 5. Appointments get an extra rate limit (30 requests per hour per client).
  app.use(
    '/api/appointments',
    rateLimit({
      windowMs: 60 * 60 * 1000,
      limit: 30,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { message: 'Too many appointment requests. Please try again later.' },
    }),
    appointmentRoutes,
  );

  // 6. Catch unmatched /api routes, then run the global error handler.
  app.use('/api', notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp;