import { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { getCurrentUser } from '../../services/api';

// Maps each role to its default landing route after sign-in.
function homeForRole(role) {
  if (role === 'patient') return '/dashboard';
  if (role === 'staff') return '/staff/support';
  if (role === 'admin') return '/admin/dashboard';
  if (role === 'doctor') return '/doctor/dashboard';
  if (role === 'receptionist') return '/receptionist/dashboard';
  return '/';
}

// Route guard: verifies the session, enforces role access, and handles password-change flow.
export default function RequireAuth({ roles, requireSuperAdmin = false, children }) {
  const location = useLocation();
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // 1. On mount, fetch the current user once to verify the session.
  useEffect(() => {
    let active = true;
    getCurrentUser()
      .then(({ user: currentUser }) => {
        if (active) setUser(currentUser);
      })
      .catch((requestError) => {
        // Ignore 401s — treated as "no session" and handled below.
        if (active && requestError.status !== 401) {
          setError(requestError.message || 'Unable to verify your sign-in.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    // 2. Prevent state updates after unmount.
    return () => {
      active = false;
    };
  }, []);

  // 3. Show a placeholder while the session check is in flight.
  if (loading) {
    return <div className="mx-auto max-w-7xl px-4 py-16 text-center text-on-surface-variant">Checking your secure session...</div>;
  }
  // 4. No user and no error means the session is gone — send to login.
  if (!user && !error) {
    return <Navigate to="/login" replace state={{ from: location, message: 'Your session has expired or is no longer active. Please sign in again.' }} />;
  }
  // 5. Any other verification error is surfaced to the user.
  if (error) {
    return <div role="alert" className="mx-auto max-w-3xl px-4 py-16 text-center text-red-700">{error}</div>;
  }
  // 6. Role mismatch — redirect to that role's home instead of the requested page.
  if (!roles.includes(user.role)) {
    return <Navigate to={homeForRole(user.role)} replace />;
  }
  // 7. Super-admin-only routes redirect non-super-admins to the admin dashboard.
  if (requireSuperAdmin && !user.isSuperAdmin) {
    return <Navigate to="/admin/dashboard" replace />;
  }
  // 8. Force users with a temporary password onto the first-login flow.
  if (user.mustChangePassword && !['/first-login', '/change-password'].includes(location.pathname)) {
    return <Navigate to="/first-login" replace />;
  }
  // 9. If the password is already changed, keep users out of the first-login page.
  if (!user.mustChangePassword && location.pathname === '/first-login') {
    return <Navigate to={homeForRole(user.role)} replace />;
  }
  // 10. All checks passed — render the protected content.
  return children;
}