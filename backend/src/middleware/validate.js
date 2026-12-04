function normalizeEmptyStrings(value) {
  // 1. Arrays: normalize every item.
  if (Array.isArray(value)) {
    return value.map((item) => normalizeEmptyStrings(item));
  }
  // 2. Objects: normalize every value.
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [key, normalizeEmptyStrings(nestedValue)]),
    );
  }
  // 3. Empty string: treat as missing.
  return value === '' ? undefined : value;
}

// Middleware that validates body, params, and query against a schema.
export function validate(schema) {
  return (req, res, next) => {
    // 1. Normalize inputs, then validate all three request parts.
    const result = schema.safeParse({
      body: normalizeEmptyStrings(req.body),
      params: normalizeEmptyStrings(req.params),
      query: normalizeEmptyStrings(req.query),
    });

    // 2. On failure, return 400 with the failing field and its message.
    if (!result.success) {
      return res.status(400).json({
        message: 'Request validation failed.',
        errors: result.error.issues.map((issue) => ({
          field: issue.path.slice(1).join('.'),
          message: issue.message,
        })),
      });
    }

    // 3. On success, attach parsed data to req.validated and continue.
    req.validated = result.data;
    return next();
  };
}