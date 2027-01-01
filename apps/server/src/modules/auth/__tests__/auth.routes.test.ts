import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';

// Use vi.hoisted() to ensure mock variables are available when vi.mock is hoisted
const { mockAuthService, mockUser, mockSession, mockOrganization, mockMembership, resetMocks } =
  vi.hoisted(() => {
    const now = new Date();
    const futureDate = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const mockUser = {
      id: 'user-123',
      email: 'test@example.com',
      name: 'Test User',
      avatarUrl: null,
      emailVerified: true,
      emailVerifiedAt: now,
      locale: 'en',
      isSuperAdmin: false,
      onboardingCompletedAt: null as Date | null,
      createdAt: now,
      updatedAt: now,
      passwordHash: 'hashed',
      deletedAt: null,
    };

    const mockSession = {
      id: 'session-123',
      userId: 'user-123',
      token: 'valid-token',
      userAgent: 'Mozilla/5.0',
      ipAddress: '127.0.0.1',
      expiresAt: futureDate,
      lastActiveAt: now,
      createdAt: now,
    };

    const mockOrganization = {
      id: 'org-123',
      name: 'Test Organization',
      slug: 'test-org',
      logoUrl: null,
    };

    const mockMembership = {
      id: 'member-123',
      organizationId: 'org-123',
      userId: 'user-123',
      role: 'MEMBER',
    };

    const mockAuthService = {
      register: vi.fn(),
      login: vi.fn(),
      logout: vi.fn(),
      getCurrentUser: vi.fn(),
      verifyEmail: vi.fn(),
      resendVerificationEmail: vi.fn(),
      forgotPassword: vi.fn(),
      resetPassword: vi.fn(),
      getSessions: vi.fn(),
      revokeSession: vi.fn(),
      getInviteByToken: vi.fn(),
      updateUserProfile: vi.fn(),
      completeOnboarding: vi.fn(),
      changePassword: vi.fn(),
      changeEmail: vi.fn(),
    };

    function resetMocks() {
      Object.values(mockAuthService).forEach((mock) => mock.mockReset());
    }

    return {
      mockAuthService,
      mockUser,
      mockSession,
      mockOrganization,
      mockMembership,
      resetMocks,
    };
  });

// Mock modules before any imports
vi.mock('../../audit/audit.service.js', () => ({
  logAudit: vi.fn(),
}));

vi.mock('../auth.service.js', () => mockAuthService);

vi.mock('../auth.middleware.js', () => ({
  requireAuth: vi.fn(
    async (request: {
      user: { id: string; email: string; name: string };
      sessionToken: string;
      sessionId: string;
    }) => {
      request.user = { id: 'user-123', email: 'test@example.com', name: 'Test User' };
      request.sessionToken = 'valid-token';
      request.sessionId = 'session-123';
    }
  ),
  setSessionCookie: vi.fn(),
  clearSessionCookie: vi.fn(),
  getClientIp: vi.fn(() => '127.0.0.1'),
}));

vi.mock('../../../utils/tokens.js', () => ({
  EXPIRATION: {
    SESSION: 7 * 24 * 60 * 60 * 1000,
  },
}));

// Import Fastify and routes after mocking
import Fastify from 'fastify';
import { authRoutes } from '../auth.routes.js';
import { env } from '../../../config/env.js';

describe('Auth Routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({
      logger: false,
    });

    // Mock request decorators
    app.decorateRequest('user', null);
    app.decorateRequest('sessionToken', null);
    app.decorateRequest('sessionId', null);

    await app.register(authRoutes, { prefix: '/auth' });
    await app.ready();
  });

  beforeEach(() => {
    resetMocks();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  // ===========================================
  // REGISTER
  // ===========================================

  describe('POST /auth/register', () => {
    it('should register a new user with invite token', async () => {
      mockAuthService.register.mockResolvedValue({
        user: mockUser,
        session: mockSession,
        organizations: [mockOrganization],
        memberships: [mockMembership],
      });

      const response = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          email: 'test@example.com',
          password: 'password123',
          name: 'Test User',
          inviteToken: 'valid-invite',
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.email).toBe('test@example.com');
      expect(body.data.user).not.toHaveProperty('passwordHash');
    });

    it('should return 400 for invalid email', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          email: 'invalid-email',
          password: 'password123',
          inviteToken: 'valid-invite',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for password too short', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          email: 'test@example.com',
          password: 'short',
          inviteToken: 'valid-invite',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for missing invite token', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          email: 'test@example.com',
          password: 'password123',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for invalid invite', async () => {
      mockAuthService.register.mockRejectedValue(new Error('Invalid or expired invite'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          email: 'test@example.com',
          password: 'password123',
          inviteToken: 'invalid-invite',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('REGISTRATION_ERROR');
    });

    it('should return 400 for duplicate email', async () => {
      mockAuthService.register.mockRejectedValue(new Error('Email already registered'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          email: 'existing@example.com',
          password: 'password123',
          inviteToken: 'valid-invite',
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  // ===========================================
  // LOGIN
  // ===========================================

  describe('POST /auth/login', () => {
    it('should login with valid credentials', async () => {
      mockAuthService.login.mockResolvedValue({
        user: mockUser,
        session: mockSession,
        organizations: [mockOrganization],
        memberships: [mockMembership],
      });

      const response = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: {
          email: 'test@example.com',
          password: 'password123',
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.email).toBe('test@example.com');
    });

    it('should return 400 for invalid email format', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: {
          email: 'invalid',
          password: 'password123',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 401 for invalid credentials', async () => {
      mockAuthService.login.mockRejectedValue(new Error('Invalid email or password'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: {
          email: 'test@example.com',
          password: 'wrongpassword',
        },
      });

      expect(response.statusCode).toBe(401);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('LOGIN_ERROR');
    });

    it('should return 401 for non-existent user', async () => {
      mockAuthService.login.mockRejectedValue(new Error('Invalid email or password'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: {
          email: 'nonexistent@example.com',
          password: 'password123',
        },
      });

      expect(response.statusCode).toBe(401);
    });
  });

  // ===========================================
  // LOGOUT
  // ===========================================

  describe('POST /auth/logout', () => {
    it('should logout successfully', async () => {
      mockAuthService.logout.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'POST',
        url: '/auth/logout',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.message).toContain('Logged out');
    });
  });

  // ===========================================
  // GET CURRENT USER
  // ===========================================

  describe('the limit of an encrypted entry', () => {
    const session = {
      user: mockUser,
      session: mockSession,
      organizations: [mockOrganization],
      memberships: [mockMembership],
    };

    it.each(['/auth/login', '/auth/register', '/auth/me'])(
      'comes with the workspaces from %s',
      async (url) => {
        mockAuthService.login.mockResolvedValue(session);
        mockAuthService.register.mockResolvedValue(session);
        mockAuthService.getCurrentUser.mockResolvedValue(session);
        const response = await app.inject(
          url === '/auth/me'
            ? { method: 'GET', url }
            : {
                method: 'POST',
                url,
                payload: {
                  email: 'test@example.com',
                  password: 'password123',
                  inviteToken: 'invite',
                },
              }
        );
        expect(response.statusCode).toBe(200);
        expect(response.json().data.e2eeEntryMaxBytes).toBe(env.E2EE_ENTRY_MAX_BYTES);
        expect(env.E2EE_ENTRY_MAX_BYTES).toBeGreaterThan(0);
      }
    );
  });

  describe('GET /auth/me', () => {
    it('should return current user data', async () => {
      mockAuthService.getCurrentUser.mockResolvedValue({
        user: mockUser,
        organizations: [mockOrganization],
        memberships: [mockMembership],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/auth/me',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.email).toBe('test@example.com');
      expect(body.data.organizations).toHaveLength(1);
    });

    it('should return 404 if user not found', async () => {
      mockAuthService.getCurrentUser.mockRejectedValue(new Error('User not found'));

      const response = await app.inject({
        method: 'GET',
        url: '/auth/me',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('USER_NOT_FOUND');
    });
  });

  // ===========================================
  // VERIFY EMAIL
  // ===========================================

  describe('POST /auth/verify-email', () => {
    it('should verify email with valid token', async () => {
      mockAuthService.verifyEmail.mockResolvedValue({
        ...mockUser,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      });

      const response = await app.inject({
        method: 'POST',
        url: '/auth/verify-email',
        payload: { token: 'valid-verification-token' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.message).toContain('verified');
    });

    it('should return 400 for missing token', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/verify-email',
        payload: {},
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for invalid token', async () => {
      mockAuthService.verifyEmail.mockRejectedValue(new Error('Invalid or expired token'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/verify-email',
        payload: { token: 'invalid-token' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('VERIFICATION_ERROR');
    });
  });

  // ===========================================
  // RESEND VERIFICATION
  // ===========================================

  describe('POST /auth/resend-verification', () => {
    it('should resend verification email', async () => {
      mockAuthService.resendVerificationEmail.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'POST',
        url: '/auth/resend-verification',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
    });

    it('should return 400 if email already verified', async () => {
      mockAuthService.resendVerificationEmail.mockRejectedValue(
        new Error('Email already verified')
      );

      const response = await app.inject({
        method: 'POST',
        url: '/auth/resend-verification',
      });

      expect(response.statusCode).toBe(400);
    });
  });

  // ===========================================
  // FORGOT PASSWORD
  // ===========================================

  describe('POST /auth/forgot-password', () => {
    it('should always return success to prevent email enumeration', async () => {
      mockAuthService.forgotPassword.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'POST',
        url: '/auth/forgot-password',
        payload: { email: 'test@example.com' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.message).toContain('If an account exists');
    });

    it('should return success even for non-existent email', async () => {
      mockAuthService.forgotPassword.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'POST',
        url: '/auth/forgot-password',
        payload: { email: 'nonexistent@example.com' },
      });

      // Should still return success to prevent enumeration
      expect(response.statusCode).toBe(200);
    });

    it('should return 400 for invalid email format', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/forgot-password',
        payload: { email: 'invalid' },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  // ===========================================
  // RESET PASSWORD
  // ===========================================

  describe('POST /auth/reset-password', () => {
    it('should reset password with valid token', async () => {
      mockAuthService.resetPassword.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'POST',
        url: '/auth/reset-password',
        payload: {
          token: 'valid-reset-token',
          password: 'newpassword123',
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
    });

    it('should return 400 for missing token', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/reset-password',
        payload: { password: 'newpassword123' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for password too short', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/reset-password',
        payload: {
          token: 'valid-token',
          password: 'short',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for invalid token', async () => {
      mockAuthService.resetPassword.mockRejectedValue(new Error('Invalid or expired token'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/reset-password',
        payload: {
          token: 'invalid-token',
          password: 'newpassword123',
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  // ===========================================
  // GET SESSIONS
  // ===========================================

  describe('GET /auth/sessions', () => {
    it('should return user sessions', async () => {
      mockAuthService.getSessions.mockResolvedValue([
        mockSession,
        { ...mockSession, id: 'session-456' },
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/auth/sessions',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.sessions).toHaveLength(2);
      expect(body.data.sessions[0]).toHaveProperty('isCurrent');
    });

    it('should mark current session', async () => {
      mockAuthService.getSessions.mockResolvedValue([mockSession]);

      const response = await app.inject({
        method: 'GET',
        url: '/auth/sessions',
      });

      const body = JSON.parse(response.body);
      expect(body.data.sessions[0].isCurrent).toBe(true);
    });
  });

  // ===========================================
  // REVOKE SESSION
  // ===========================================

  describe('DELETE /auth/sessions/:id', () => {
    it('should revoke a session', async () => {
      mockAuthService.revokeSession.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'DELETE',
        url: '/auth/sessions/session-456',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
    });

    it('should return 404 for non-existent session', async () => {
      mockAuthService.revokeSession.mockRejectedValue(new Error('Session not found'));

      const response = await app.inject({
        method: 'DELETE',
        url: '/auth/sessions/nonexistent',
      });

      expect(response.statusCode).toBe(404);
    });
  });

  // ===========================================
  // GET INVITE
  // ===========================================

  describe('GET /auth/invite/:token', () => {
    it('should return invite details', async () => {
      mockAuthService.getInviteByToken.mockResolvedValue({
        email: 'invited@example.com',
        organization: {
          name: 'Test Organization',
          logoUrl: null,
        },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/auth/invite/valid-invite-token',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.email).toBe('invited@example.com');
      expect(body.data.organization.name).toBe('Test Organization');
    });

    it('should return 404 for invalid invite token', async () => {
      mockAuthService.getInviteByToken.mockResolvedValue(null);

      const response = await app.inject({
        method: 'GET',
        url: '/auth/invite/invalid-token',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('INVITE_NOT_FOUND');
    });

    it('should return 404 for expired invite', async () => {
      mockAuthService.getInviteByToken.mockResolvedValue(null);

      const response = await app.inject({
        method: 'GET',
        url: '/auth/invite/expired-token',
      });

      expect(response.statusCode).toBe(404);
    });
  });

  // ===========================================
  // UPDATE PROFILE
  // ===========================================

  describe('PATCH /auth/profile', () => {
    it('should update user profile with name', async () => {
      const updatedUser = { ...mockUser, name: 'New Name' };
      mockAuthService.updateUserProfile.mockResolvedValue(updatedUser);

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/profile',
        payload: { name: 'New Name' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.name).toBe('New Name');
      expect(body.data.user).not.toHaveProperty('passwordHash');
    });

    it('should update user profile with locale', async () => {
      const updatedUser = { ...mockUser, locale: 'en-GB' };
      mockAuthService.updateUserProfile.mockResolvedValue(updatedUser);

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/profile',
        payload: { locale: 'en-GB' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.locale).toBe('en-GB');
    });

    it('should return 400 for empty name', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/profile',
        payload: { name: '' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for invalid locale (too short)', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/profile',
        payload: { locale: 'a' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 if no valid fields provided', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/profile',
        payload: {},
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 on service error', async () => {
      mockAuthService.updateUserProfile.mockRejectedValue(new Error('Update failed'));

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/profile',
        payload: { name: 'New Name' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('PROFILE_UPDATE_ERROR');
    });
  });

  // ===========================================
  // COMPLETE ONBOARDING
  // ===========================================

  describe('PATCH /auth/onboarding', () => {
    it('should mark onboarding as completed', async () => {
      const now = new Date();
      const updatedUser = { ...mockUser, onboardingCompletedAt: now };
      mockAuthService.completeOnboarding.mockResolvedValue(updatedUser);

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/onboarding',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.onboardingCompletedAt).toBeTruthy();
      expect(body.data.user).not.toHaveProperty('passwordHash');
    });

    it('should return 400 on service error', async () => {
      mockAuthService.completeOnboarding.mockRejectedValue(new Error('Update failed'));

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/onboarding',
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('ONBOARDING_ERROR');
    });
  });

  // ===========================================
  // CHANGE PASSWORD
  // ===========================================

  describe('POST /auth/change-password', () => {
    it('should change password with valid current and new password', async () => {
      mockAuthService.changePassword.mockResolvedValue(undefined);

      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: {
          currentPassword: 'OldPass123!',
          newPassword: 'NewPass456!',
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.message).toContain('changed');
      expect(mockAuthService.changePassword).toHaveBeenCalledWith(
        'user-123',
        'OldPass123!',
        'NewPass456!'
      );
    });

    it('should return 400 for missing currentPassword', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: { newPassword: 'NewPass456!' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for missing newPassword', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: { currentPassword: 'OldPass123!' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for newPassword too short', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: {
          currentPassword: 'OldPass123!',
          newPassword: 'short',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for newPassword too long', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: {
          currentPassword: 'OldPass123!',
          newPassword: 'a'.repeat(129),
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 when current password is incorrect', async () => {
      mockAuthService.changePassword.mockRejectedValue(new Error('Current password is incorrect'));

      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: {
          currentPassword: 'WrongPass!',
          newPassword: 'NewPass456!',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('CHANGE_PASSWORD_ERROR');
    });

    it('should return 400 when new password is same as current', async () => {
      mockAuthService.changePassword.mockRejectedValue(
        new Error('New password must be different from current password')
      );

      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        payload: {
          currentPassword: 'SamePass123!',
          newPassword: 'SamePass123!',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('CHANGE_PASSWORD_ERROR');
    });
  });

  // ===========================================
  // CHANGE EMAIL
  // ===========================================

  describe('PATCH /auth/email', () => {
    it('should change email with valid password', async () => {
      const updatedUser = { ...mockUser, email: 'new@example.com', emailVerified: false };
      mockAuthService.changeEmail.mockResolvedValue(updatedUser);

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/email',
        payload: {
          newEmail: 'new@example.com',
          password: 'ValidPass123!',
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.data.user.email).toBe('new@example.com');
      expect(body.data.user).not.toHaveProperty('passwordHash');
      expect(mockAuthService.changeEmail).toHaveBeenCalledWith(
        'user-123',
        'new@example.com',
        'ValidPass123!'
      );
    });

    it('should return 400 for invalid email format', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/email',
        payload: {
          newEmail: 'not-an-email',
          password: 'ValidPass123!',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 for missing password', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/email',
        payload: { newEmail: 'new@example.com' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 for missing newEmail', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/email',
        payload: { password: 'ValidPass123!' },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 400 when email is already taken', async () => {
      mockAuthService.changeEmail.mockRejectedValue(new Error('Email is already in use'));

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/email',
        payload: {
          newEmail: 'taken@example.com',
          password: 'ValidPass123!',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('CHANGE_EMAIL_ERROR');
    });

    it('should return 400 when password is incorrect', async () => {
      mockAuthService.changeEmail.mockRejectedValue(new Error('Password is incorrect'));

      const response = await app.inject({
        method: 'PATCH',
        url: '/auth/email',
        payload: {
          newEmail: 'new@example.com',
          password: 'WrongPass!',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('CHANGE_EMAIL_ERROR');
    });
  });
});
