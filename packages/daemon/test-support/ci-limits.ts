/**
 * How long a test may take where it names no limit of its own. The limit is
 * there for a test that hangs. GitHub's runners need two to five times as long
 * as a developer's machine, and dozens of tests came within a second of
 * Vitest's own 5 seconds there. A developer's machine keeps that one.
 */
export const CI_LIMITS = process.env.CI ? { testTimeout: 30_000, hookTimeout: 30_000 } : {};
